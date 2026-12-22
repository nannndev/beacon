use beacon_core::{APITester, EndpointTest, MetricsSnapshot, TestConfig};
use futures_util::{SinkExt, StreamExt};
use serde_json::json;
use std::collections::HashMap;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use tokio_tungstenite::tungstenite::handshake::server::{Request, Response};
use tokio_tungstenite::tungstenite::Message;

/// Echoes frames, except: `drop` closes the connection, `silent` gets no reply, and
/// `whoami` answers with the `Authorization` and `Cookie` headers of the handshake.
/// Also returns how many connections were accepted.
async fn server() -> (String, Arc<AtomicUsize>) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let connections = Arc::new(AtomicUsize::new(0));
    let count = connections.clone();
    tokio::spawn(async move {
        while let Ok((tcp, _)) = listener.accept().await {
            count.fetch_add(1, Ordering::SeqCst);
            tokio::spawn(async move {
                let mut seen = String::new();
                let handshake = |req: &Request, mut res: Response| {
                    let get = |k: &str| req.headers().get(k).and_then(|v| v.to_str().ok()).unwrap_or("-").to_string();
                    seen = format!("{} {}", get("authorization"), get("cookie"));
                    res.headers_mut().insert("set-cookie", "sid=ws1; Path=/".parse().unwrap());
                    Ok(res)
                };
                let Ok(mut ws) = tokio_tungstenite::accept_hdr_async(tcp, handshake).await else { return };
                while let Some(Ok(msg)) = ws.next().await {
                    let reply = match msg {
                        Message::Text(t) if t == "drop" => return,
                        Message::Text(t) if t == "silent" => continue,
                        Message::Text(t) if t == "whoami" => Message::Text(seen.clone()),
                        m @ (Message::Text(_) | Message::Binary(_)) => m,
                        _ => continue,
                    };
                    let _ = ws.send(Message::Ping(vec![1])).await; // must not count as the reply
                    if ws.send(reply).await.is_err() {
                        return;
                    }
                }
            });
        }
    });
    (addr.to_string(), connections)
}

fn endpoint(url: String, message: &str) -> EndpointTest {
    let mut test = EndpointTest::new(None, "ws".into(), url, Some("GET".into()));
    test.target_type = "websocket".into();
    test.ws_message = message.into();
    test.request_options = serde_json::from_value(json!({ "timeout_s": 0.5 })).unwrap();
    test
}

fn config(base: &str, vars: &[(&str, &str)]) -> TestConfig {
    let vars: HashMap<String, String> = vars.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect();
    let mut config = TestConfig::new(base.into(), vars, vec![]);
    config.cookie_scope = uuid::Uuid::new_v4().to_string();
    config
}

fn tester(test: EndpointTest) -> APITester {
    APITester::new(test, config("", &[]), 1, 0, 1, None)
}

async fn run(test: EndpointTest, workers: usize, total: u64) -> (MetricsSnapshot, Vec<String>) {
    let mut logs = Vec::new();
    let tester = APITester::new(test, config("", &[]), workers, 0, total, None);
    let snap = tester.run_mode("websocket", &json!({}), &mut |_, _| {}, &mut |l| logs.push(l)).await;
    (snap, logs)
}

#[tokio::test]
async fn send_resolves_variables_extracts_and_asserts() {
    let (addr, _) = server().await;
    let mut test = endpoint("/live".into(), r#"{"token":"{{name}}-1"}"#);
    test.extractors = HashMap::from([("tok".to_string(), "body.token".to_string())]);
    test.assertions = vec![json!({ "type": "status", "op": "eq", "value": 200 })];
    let config = config(&format!("http://{addr}"), &[("name", "alice")]);
    let out = APITester::new(test, config.clone(), 1, 0, 1, None).execute_single().await.unwrap();
    assert_eq!(out.json.unwrap()["token"], "alice-1");
    assert_eq!(config.snapshot_variables()["tok"], "alice-1");
    assert_eq!(out.assertions.len(), 1);
    assert!(out.assertions[0].ok, "{:?}", out.assertions);
    let ws = out.ws.unwrap();
    assert_eq!((ws.received_type.as_str(), ws.sent.as_str()), ("text", r#"{"token":"alice-1"}"#));
}

#[tokio::test]
async fn handshake_carries_headers_and_cookies() {
    let (addr, _) = server().await;
    let mut test = endpoint(format!("ws://{addr}/"), "whoami");
    test.headers.insert("Authorization".into(), json!("Bearer {{t}}"));
    let config = config("", &[("t", "abc")]);
    let send = || APITester::new(test.clone(), config.clone(), 1, 0, 1, None);
    assert_eq!(send().execute_single().await.unwrap().body, "Bearer abc -");
    assert_eq!(send().execute_single().await.unwrap().body, "Bearer abc sid=ws1");
}

#[tokio::test]
async fn binary_messages_are_base64_both_ways() {
    let (addr, _) = server().await;
    let mut test = endpoint(format!("ws://{addr}/"), "AAEC/w==");
    test.ws_message_type = "binary".into();
    let out = tester(test.clone()).execute_single().await.unwrap();
    assert_eq!(out.body, "AAEC/w==");
    assert_eq!(out.ws.unwrap().raw_bytes, 4);
    test.ws_message = "not base64!".into();
    assert_eq!(tester(test).execute_ws().await.unwrap_err().phase, "message");
}

#[tokio::test]
async fn failures_name_their_phase() {
    let (addr, _) = server().await;
    for (url, message, phase) in [
        (format!("ws://{addr}/"), "silent", "timeout"),
        (format!("ws://{addr}/"), "drop", "receive"),
        ("ws://127.0.0.1:9/".to_string(), "hi", "connect"),
    ] {
        let err = tester(endpoint(url, message)).execute_ws().await.unwrap_err();
        assert_eq!(err.phase, phase, "{}", err.message);
        assert!(!err.message.is_empty());
    }
}

#[tokio::test]
async fn websocket_mode_reuses_one_connection_per_worker() {
    let (addr, connections) = server().await;
    let (snap, logs) = run(endpoint(format!("ws://{addr}/"), "hi"), 3, 20).await;
    assert_eq!((snap.attempts, snap.success, snap.errors), (20, 20, 0), "{logs:?}");
    assert_eq!((snap.ws_messages_sent, snap.ws_messages_received, snap.ws_disconnects), (20, 20, 0));
    assert_eq!(connections.load(Ordering::SeqCst), 3);
}

#[tokio::test]
async fn websocket_mode_reconnects_and_counts_every_message() {
    let (addr, connections) = server().await;
    let (snap, logs) = run(endpoint(format!("ws://{addr}/"), "drop"), 1, 4).await;
    assert_eq!((snap.attempts, snap.errors, snap.ws_disconnects), (4, 4, 4), "{logs:?}");
    assert_eq!(connections.load(Ordering::SeqCst), 4);

    // No reply is an error, but the server did not drop the connection.
    let (snap, _) = run(endpoint(format!("ws://{addr}/"), "silent"), 1, 2).await;
    assert_eq!((snap.attempts, snap.errors, snap.ws_disconnects), (2, 2, 0));

    let (snap, logs) = run(endpoint("ws://127.0.0.1:9/".into(), "hi"), 2, 5).await;
    assert_eq!((snap.attempts, snap.errors), (5, 5));
    assert!(logs.iter().any(|l| l.contains("refused")), "{logs:?}");
}

/// `wss://` with a self-signed certificate: refused by default, accepted with verify_ssl off.
#[tokio::test]
async fn tls_verification_follows_the_endpoint_option() {
    let rcgen::CertifiedKey { cert, signing_key } = rcgen::generate_simple_self_signed(vec!["localhost".to_string()]).unwrap();
    let key = rustls::pki_types::PrivateKeyDer::try_from(signing_key.serialize_der()).unwrap();
    let tls = rustls::ServerConfig::builder_with_provider(Arc::new(rustls::crypto::ring::default_provider()))
        .with_safe_default_protocol_versions()
        .unwrap()
        .with_no_client_auth()
        .with_single_cert(vec![cert.der().clone()], key)
        .unwrap();
    let acceptor = tokio_rustls::TlsAcceptor::from(Arc::new(tls));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        while let Ok((tcp, _)) = listener.accept().await {
            let Ok(stream) = acceptor.accept(tcp).await else { continue };
            let Ok(mut ws) = tokio_tungstenite::accept_async(stream).await else { continue };
            if let Some(Ok(msg)) = ws.next().await {
                let _ = ws.send(msg).await;
            }
        }
    });
    let mut test = endpoint(format!("wss://127.0.0.1:{port}/"), "secret");
    test.request_options = serde_json::from_value(json!({ "timeout_s": 3 })).unwrap();
    let err = tester(test.clone()).execute_ws().await.unwrap_err();
    assert_eq!(err.phase, "connect");
    assert!(err.message.to_lowercase().contains("certificate"), "{}", err.message);
    test.request_options = serde_json::from_value(json!({ "timeout_s": 3, "verify_ssl": false })).unwrap();
    assert_eq!(tester(test).execute_single().await.unwrap().body, "secret");
}
