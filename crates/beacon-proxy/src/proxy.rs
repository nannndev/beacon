//! Embedded HTTP & HTTPS MITM capture proxy server + exchange replay.

use crate::mitm::MitmCa;
use crate::rewrite::{
    apply_request_rules, apply_response_rules, MutableRequest, MutableResponse,
};
use crate::store::TrafficStore;
use http_body_util::{BodyExt, Full};
use hyper::body::{Bytes, Incoming};
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper::{Method, Request, Response, StatusCode};
use hyper_util::rt::TokioIo;
use parking_lot::Mutex;
use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::oneshot;
use tokio_rustls::TlsAcceptor;
use url::Url;
use uuid::Uuid;

pub struct ProxyController {
    store: Arc<TrafficStore>,
    mitm_ca: Arc<MitmCa>,
    running: Mutex<Option<RunningProxy>>,
}

struct RunningProxy {
    addr: SocketAddr,
    mitm_enabled: bool,
    shutdown_tx: oneshot::Sender<()>,
}

impl ProxyController {
    pub fn new(store: Arc<TrafficStore>, mitm_ca: Arc<MitmCa>) -> Self {
        Self {
            store,
            mitm_ca,
            running: Mutex::new(None),
        }
    }

    pub fn status(&self) -> (bool, Option<String>, bool) {
        let guard = self.running.lock();
        match &*guard {
            Some(r) => (true, Some(r.addr.to_string()), r.mitm_enabled),
            None => (false, None, true),
        }
    }

    pub async fn start(&self, port: u16, mitm_enabled: bool, allow_lan: bool) -> Result<String, String> {
        if let Some(existing) = &*self.running.lock() {
            return Ok(existing.addr.to_string());
        }

        let host = if allow_lan { "0.0.0.0" } else { "127.0.0.1" };
        let bind_addr: SocketAddr = format!("{host}:{port}")
            .parse()
            .map_err(|e| format!("Invalid bind port: {e}"))?;
        let listener = TcpListener::bind(bind_addr)
            .await
            .map_err(|e| format!("Failed to bind proxy on {bind_addr}: {e}"))?;
        let actual_addr = listener
            .local_addr()
            .map_err(|e| format!("Failed to get proxy local addr: {e}"))?;

        let (tx, mut rx) = oneshot::channel::<()>();
        let store = Arc::clone(&self.store);
        let mitm_ca = Arc::clone(&self.mitm_ca);
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(30))
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|e| format!("Failed to build proxy HTTP client: {e}"))?;

        tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = &mut rx => break,
                    accepted = listener.accept() => {
                        let Ok((stream, _)) = accepted else { continue };
                        let st = Arc::clone(&store);
                        let ca = Arc::clone(&mitm_ca);
                        let cl = client.clone();
                        tokio::spawn(async move {
                            let io = TokioIo::new(stream);
                            let svc = service_fn(move |req| {
                                handle_proxy_request(req, Arc::clone(&st), Arc::clone(&ca), cl.clone(), mitm_enabled)
                            });
                            let _ = http1::Builder::new()
                                .preserve_header_case(true)
                                .serve_connection(io, svc)
                                .with_upgrades()
                                .await;
                        });
                    }
                }
            }
        });

        *self.running.lock() = Some(RunningProxy {
            addr: actual_addr,
            mitm_enabled,
            shutdown_tx: tx,
        });

        Ok(actual_addr.to_string())
    }

    pub fn stop(&self) -> bool {
        let mut guard = self.running.lock();
        if let Some(r) = guard.take() {
            let _ = r.shutdown_tx.send(());
            true
        } else {
            false
        }
    }
}

async fn handle_proxy_request(
    req: Request<Incoming>,
    store: Arc<TrafficStore>,
    mitm_ca: Arc<MitmCa>,
    client: reqwest::Client,
    mitm_enabled: bool,
) -> Result<Response<Full<Bytes>>, hyper::Error> {
    if req.method() == Method::CONNECT {
        if let Some(authority) = req.uri().authority().map(|a| a.to_string()) {
            let host_only = authority.split(':').next().unwrap_or(&authority).to_string();
            let tls_cfg = if mitm_enabled {
                mitm_ca.server_config_for_host(&host_only).ok()
            } else {
                None
            };

            tokio::spawn(async move {
                if let Ok(upgraded) = hyper::upgrade::on(req).await {
                    if let Some(cfg) = tls_cfg {
                        let acceptor = TlsAcceptor::from(cfg);
                        if let Ok(tls_stream) = acceptor.accept(TokioIo::new(upgraded)).await {
                            let st = Arc::clone(&store);
                            let cl = client.clone();
                            let auth_clone = authority.clone();
                            let inner_svc = service_fn(move |inner_req| {
                                handle_inner_http(
                                    inner_req,
                                    Arc::clone(&st),
                                    cl.clone(),
                                    Some(auth_clone.clone()),
                                )
                            });
                            let _ = http1::Builder::new()
                                .preserve_header_case(true)
                                .serve_connection(TokioIo::new(tls_stream), inner_svc)
                                .await;
                            return;
                        }
                    } else {
                        let mut client_io = TokioIo::new(upgraded);
                        if let Ok(mut server_stream) = TcpStream::connect(&authority).await {
                            let _ = tokio::io::copy_bidirectional(&mut client_io, &mut server_stream).await;
                        }
                    }
                }
            });
            return Ok(Response::builder()
                .status(StatusCode::OK)
                .body(Full::new(Bytes::new()))
                .unwrap());
        }
    }

    handle_inner_http(req, store, client, None).await
}

async fn handle_inner_http(
    req: Request<Incoming>,
    store: Arc<TrafficStore>,
    client: reqwest::Client,
    https_authority: Option<String>,
) -> Result<Response<Full<Bytes>>, hyper::Error> {
    let method = req.method().as_str().to_string();
    let uri = req.uri().to_string();
    let mut headers = HashMap::new();
    for (k, v) in req.headers() {
        if let Ok(s) = v.to_str() {
            headers.insert(k.as_str().to_string(), s.to_string());
        }
    }

    let full_url = if uri.starts_with("http://") || uri.starts_with("https://") {
        uri
    } else if let Some(auth) = https_authority {
        let host_part = auth.strip_suffix(":443").unwrap_or(&auth);
        let path_part = if uri.starts_with('/') { uri } else { format!("/{uri}") };
        format!("https://{host_part}{path_part}")
    } else if let Some(host) = headers.get("host").or_else(|| headers.get("Host")) {
        format!("http://{host}{uri}")
    } else {
        return Ok(Response::builder()
            .status(StatusCode::BAD_REQUEST)
            .body(Full::new(Bytes::from_static(b"Missing proxy target host")))
            .unwrap());
    };

    let body_bytes = match req.into_body().collect().await {
        Ok(b) => b.to_bytes().to_vec(),
        Err(_) => Vec::new(),
    };

    let rules = store.list_rules().unwrap_or_default();
    let mut m_req = MutableRequest {
        method,
        url: full_url,
        headers,
        body: body_bytes,
    };
    let mut traces = apply_request_rules(&rules, &mut m_req);

    let started = Instant::now();
    let req_method = reqwest::Method::from_bytes(m_req.method.as_bytes()).unwrap_or(reqwest::Method::GET);
    let mut builder = client.request(req_method, &m_req.url);
    for (k, v) in &m_req.headers {
        if !k.eq_ignore_ascii_case("host") && !k.eq_ignore_ascii_case("proxy-connection") {
            builder = builder.header(k.as_str(), v.as_str());
        }
    }
    if !m_req.body.is_empty() {
        builder = builder.body(m_req.body.clone());
    }

    match builder.send().await {
        Ok(upstream) => {
            let status = upstream.status().as_u16();
            let mut resp_headers = HashMap::new();
            for (k, v) in upstream.headers() {
                if let Ok(s) = v.to_str() {
                    resp_headers.insert(k.as_str().to_string(), s.to_string());
                }
            }
            let resp_body = upstream.bytes().await.unwrap_or_default().to_vec();
            let mut m_resp = MutableResponse {
                status,
                headers: resp_headers,
                body: resp_body,
            };
            let resp_traces = apply_response_rules(&rules, &m_req, &mut m_resp);
            traces.extend(resp_traces);

            let duration_ms = started.elapsed().as_millis() as u64;
            let host = Url::parse(&m_req.url)
                .ok()
                .and_then(|u| u.host_str().map(str::to_string))
                .unwrap_or_default();
            let content_type = m_resp
                .headers
                .iter()
                .find(|(k, _)| k.eq_ignore_ascii_case("content-type"))
                .map(|(_, v)| v.clone())
                .unwrap_or_default();

            let _ = store.record_exchange(
                &Uuid::new_v4().to_string(),
                &host,
                &m_req.method,
                &m_req.url,
                m_resp.status,
                &content_type,
                &m_req.headers,
                &m_req.body,
                &m_resp.headers,
                &m_resp.body,
                duration_ms,
                &traces,
            );

            let mut out = Response::builder().status(m_resp.status);
            for (k, v) in &m_resp.headers {
                if !k.eq_ignore_ascii_case("transfer-encoding") && !k.eq_ignore_ascii_case("content-length") {
                    out = out.header(k.as_str(), v.as_str());
                }
            }
            Ok(out.body(Full::new(Bytes::from(m_resp.body))).unwrap())
        }
        Err(e) => Ok(Response::builder()
            .status(StatusCode::BAD_GATEWAY)
            .body(Full::new(Bytes::from(format!("Upstream proxy error: {e}"))))
            .unwrap()),
    }
}
