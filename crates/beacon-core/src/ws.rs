//! WebSocket transport: one connection exchanging one message and one reply at a time.

use crate::models::RequestOptions;
use base64::{engine::general_purpose::STANDARD, Engine};
use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::str::FromStr;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::net::TcpStream;
use tokio::time::timeout;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::{HeaderName, HeaderValue};
use tokio_tungstenite::tungstenite::{Error, Message};
use tokio_tungstenite::{Connector, MaybeTlsStream, WebSocketStream};

const DEFAULT_TIMEOUT_S: f64 = 10.0;

/// Set by the handshake itself; a user value would break it.
const HANDSHAKE_HEADERS: [&str; 5] = ["connection", "upgrade", "sec-websocket-key", "sec-websocket-version", "content-length"];

/// Where an exchange failed: `connect`, `message` (not valid base64),
/// `send`, `receive` or `timeout`. Only `send` and `receive` mean a lost connection.
#[derive(Debug, Clone)]
pub struct WsError {
    pub phase: &'static str,
    pub message: String,
}

impl WsError {
    fn new(phase: &'static str, message: impl Into<String>) -> Self {
        Self { phase, message: message.into() }
    }
}

/// WebSocket details of one exchange, next to the fields shared with HTTP.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WsExchange {
    pub message_type: String,
    pub sent: String,
    pub received_type: String,
    pub raw_bytes: usize,
    pub recv_ms: f64,
}

pub struct WsConnection {
    stream: WebSocketStream<MaybeTlsStream<TcpStream>>,
    timeout: Duration,
    /// Response headers of the handshake.
    pub headers: HashMap<String, String>,
    pub set_cookies: Vec<String>,
}

/// `http(s)://` becomes `ws(s)://`, so a path on the project base URL works too.
pub fn ws_url(target: &str) -> String {
    match target.split_once("://") {
        Some((scheme, rest)) if scheme.eq_ignore_ascii_case("http") => format!("ws://{rest}"),
        Some((scheme, rest)) if scheme.eq_ignore_ascii_case("https") => format!("wss://{rest}"),
        Some(_) => target.to_string(),
        None => format!("ws://{target}"),
    }
}

fn describe(err: &Error) -> String {
    match err {
        Error::Http(res) => format!("The server answered HTTP {} instead of opening a WebSocket", res.status().as_u16()),
        Error::ConnectionClosed | Error::AlreadyClosed => "The server closed the connection".into(),
        other => other.to_string(),
    }
}

impl WsConnection {
    pub async fn connect(url: &str, headers: &HashMap<String, String>, options: Option<&RequestOptions>) -> Result<Self, WsError> {
        let fail = |message: String| WsError::new("connect", message);
        let mut request = url.into_client_request().map_err(|e| fail(describe(&e)))?;
        for (k, v) in headers {
            if HANDSHAKE_HEADERS.iter().any(|h| k.eq_ignore_ascii_case(h)) {
                continue;
            }
            if let (Ok(name), Ok(value)) = (HeaderName::from_str(k), HeaderValue::from_str(v)) {
                request.headers_mut().insert(name, value);
            }
        }
        let limit = Duration::from_secs_f64(options.and_then(|o| o.timeout_s).filter(|s| *s > 0.0).unwrap_or(DEFAULT_TIMEOUT_S));
        let verify = options.and_then(|o| o.verify_ssl).unwrap_or(true);
        let connector = tls::connector(verify).map_err(fail)?;
        let (stream, response) = timeout(limit, tokio_tungstenite::connect_async_tls_with_config(request, None, true, Some(connector)))
            .await
            .map_err(|_| fail(format!("No connection within {} s", limit.as_secs_f64())))?
            .map_err(|e| fail(describe(&e)))?;

        let mut out = HashMap::new();
        let mut set_cookies = Vec::new();
        for (k, v) in response.headers() {
            if let Ok(v) = v.to_str() {
                if k.as_str() == "set-cookie" {
                    set_cookies.push(v.to_string());
                }
                out.insert(k.as_str().to_string(), v.to_string());
            }
        }
        Ok(Self { stream, timeout: limit, headers: out, set_cookies })
    }

    /// Sends `message` and waits for the next text or binary frame. Returns its content
    /// (base64 for binary). After an error the connection must be dropped: a late reply
    /// would be taken for the answer to the next message.
    pub async fn exchange(&mut self, message: &str, message_type: &str) -> Result<(String, WsExchange), WsError> {
        let frame = if message_type == "binary" {
            Message::Binary(STANDARD.decode(message.trim()).map_err(|_| WsError::new("message", "The binary message is not valid base64"))?)
        } else {
            Message::Text(message.to_string())
        };
        let limit = self.timeout;
        let no_reply = || WsError::new("timeout", format!("No reply within {} s", limit.as_secs_f64()));
        timeout(limit, self.stream.send(frame))
            .await
            .map_err(|_| WsError::new("send", format!("Could not send the message within {} s", limit.as_secs_f64())))?
            .map_err(|e| WsError::new("send", describe(&e)))?;

        let waiting = Instant::now();
        let reply = async {
            loop {
                match self.stream.next().await {
                    Some(Ok(Message::Text(text))) => return Ok((text.len(), "text", text)),
                    Some(Ok(Message::Binary(bytes))) => return Ok((bytes.len(), "binary", STANDARD.encode(&bytes))),
                    Some(Ok(Message::Close(Some(frame)))) => {
                        let reason = if frame.reason.is_empty() { String::new() } else { format!(": {}", frame.reason) };
                        return Err(WsError::new("receive", format!("The server closed the connection (code {}{reason})", u16::from(frame.code))));
                    }
                    Some(Ok(Message::Close(None))) | None => return Err(WsError::new("receive", "The server closed the connection")),
                    Some(Ok(_)) => {} // ping and pong are answered by the library
                    Some(Err(e)) => return Err(WsError::new("receive", describe(&e))),
                }
            }
        };
        let (raw_bytes, received_type, body) = timeout(limit, reply).await.map_err(|_| no_reply())??;
        Ok((
            body,
            WsExchange {
                message_type: message_type.to_string(),
                sent: message.to_string(),
                received_type: received_type.to_string(),
                raw_bytes,
                recv_ms: waiting.elapsed().as_secs_f64() * 1000.0,
            },
        ))
    }

    pub async fn close(mut self) {
        let _ = timeout(Duration::from_secs(1), self.stream.close(None)).await;
    }
}

mod tls {
    use super::*;
    use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
    use rustls::crypto::{ring, verify_tls12_signature, verify_tls13_signature, CryptoProvider};
    use rustls::pki_types::{CertificateDer, ServerName, UnixTime};
    use rustls::{ClientConfig, DigitallySignedStruct, RootCertStore, SignatureScheme};

    pub fn connector(verify: bool) -> Result<Connector, String> {
        let provider = Arc::new(ring::default_provider());
        let builder = ClientConfig::builder_with_provider(provider.clone())
            .with_safe_default_protocol_versions()
            .map_err(|e| format!("Could not set up TLS: {e}"))?;
        let config = if verify {
            let roots = RootCertStore { roots: webpki_roots::TLS_SERVER_ROOTS.to_vec() };
            builder.with_root_certificates(roots).with_no_client_auth()
        } else {
            builder.dangerous().with_custom_certificate_verifier(Arc::new(AcceptAny(provider))).with_no_client_auth()
        };
        Ok(Connector::Rustls(Arc::new(config)))
    }

    /// Used only when the endpoint turns off "verify SSL", as for HTTP requests.
    #[derive(Debug)]
    struct AcceptAny(Arc<CryptoProvider>);

    impl ServerCertVerifier for AcceptAny {
        fn verify_server_cert(&self, _: &CertificateDer<'_>, _: &[CertificateDer<'_>], _: &ServerName<'_>, _: &[u8], _: UnixTime) -> Result<ServerCertVerified, rustls::Error> {
            Ok(ServerCertVerified::assertion())
        }
        fn verify_tls12_signature(&self, message: &[u8], cert: &CertificateDer<'_>, dss: &DigitallySignedStruct) -> Result<HandshakeSignatureValid, rustls::Error> {
            verify_tls12_signature(message, cert, dss, &self.0.signature_verification_algorithms)
        }
        fn verify_tls13_signature(&self, message: &[u8], cert: &CertificateDer<'_>, dss: &DigitallySignedStruct) -> Result<HandshakeSignatureValid, rustls::Error> {
            verify_tls13_signature(message, cert, dss, &self.0.signature_verification_algorithms)
        }
        fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
            self.0.signature_verification_algorithms.supported_schemes()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::ws_url;

    #[test]
    fn http_targets_become_websocket_urls() {
        assert_eq!(ws_url("https://api.example/live"), "wss://api.example/live");
        assert_eq!(ws_url("http://localhost:8080/ws"), "ws://localhost:8080/ws");
        assert_eq!(ws_url("wss://api.example/live"), "wss://api.example/live");
        assert_eq!(ws_url("localhost:8080/ws"), "ws://localhost:8080/ws");
    }
}
