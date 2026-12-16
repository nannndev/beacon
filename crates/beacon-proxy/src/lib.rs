//! Beacon Capture Proxy & Rewrite Engine (`beacon-proxy`)
//! Ported from ARTEX `traffic/` + `traffic/rewrite/`.

pub mod mitm;
pub mod proxy;
pub mod rewrite;
pub mod socks5;
pub mod store;

use axum::{
    extract::{Path, Query, State},
    http::{header, StatusCode},
    response::{IntoResponse, Json},
    routing::{get, post, put},
    Router,
};
use mitm::MitmCa;
use proxy::ProxyController;
use rewrite::{validate_rule, RewriteRule};
use socks5::Socks5Controller;
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, Instant};
use store::TrafficStore;
use url::Url;
use uuid::Uuid;

#[derive(Clone)]
pub struct ProxyState {
    pub store: Arc<TrafficStore>,
    pub mitm_ca: Arc<MitmCa>,
    pub controller: Arc<ProxyController>,
    pub socks5: Arc<Socks5Controller>,
}

impl ProxyState {
    pub fn new(data_dir: impl AsRef<std::path::Path>) -> Result<Self, String> {
        let store = Arc::new(TrafficStore::open(&data_dir)?);
        let mitm_ca = Arc::new(MitmCa::load_or_create(&data_dir)?);
        let controller = Arc::new(ProxyController::new(Arc::clone(&store), Arc::clone(&mitm_ca)));
        let socks5 = Arc::new(Socks5Controller::new());
        Ok(Self {
            store,
            mitm_ca,
            controller,
            socks5,
        })
    }
}

type ApiResult = Result<Json<Value>, (StatusCode, Json<Value>)>;

fn bad(msg: impl Into<String>) -> (StatusCode, Json<Value>) {
    (StatusCode::BAD_REQUEST, Json(json!({ "detail": msg.into() })))
}

fn server_err(msg: impl Into<String>) -> (StatusCode, Json<Value>) {
    (
        StatusCode::INTERNAL_SERVER_ERROR,
        Json(json!({ "detail": msg.into() })),
    )
}

async fn capture_status(State(state): State<ProxyState>) -> ApiResult {
    let (running, addr, mitm_enabled) = state.controller.status();
    let ca_path = std::fs::canonicalize(state.mitm_ca.ca_cert_path())
        .unwrap_or_else(|_| state.mitm_ca.ca_cert_path().to_path_buf());
    Ok(Json(json!({
        "running": running,
        "addr": addr,
        "mitm_enabled": mitm_enabled,
        "ca_cert_url": "/proxy/ca.crt",
        "ca_cert_path": ca_path.to_string_lossy(),
    })))
}

#[derive(Deserialize)]
struct StartProxyReq {
    #[serde(default = "default_port")]
    port: u16,
    #[serde(default = "default_true")]
    mitm: bool,
    #[serde(default)]
    allow_lan: bool,
}

fn default_port() -> u16 {
    8888
}

fn default_true() -> bool {
    true
}

async fn capture_start(
    State(state): State<ProxyState>,
    body: Option<Json<StartProxyReq>>,
) -> ApiResult {
    let (port, mitm, allow_lan) = match body {
        Some(b) => (b.port, b.mitm, b.allow_lan),
        None => (8888, true, false),
    };
    let addr = state.controller.start(port, mitm, allow_lan).await.map_err(bad)?;
    Ok(Json(json!({ "running": true, "addr": addr, "mitm_enabled": mitm, "allow_lan": allow_lan })))
}

async fn capture_test(State(state): State<ProxyState>) -> ApiResult {
    let (running, addr, _) = state.controller.status();
    if !running {
        return Err(bad("Start the Capture Proxy first"));
    }
    let proxy_addr = addr.unwrap_or_else(|| "127.0.0.1:8888".into()).replace("0.0.0.0", "127.0.0.1");
    let proxy = reqwest::Proxy::http(format!("http://{proxy_addr}"))
        .map_err(|e| bad(format!("Invalid proxy address: {e}")))?;
    let client = reqwest::Client::builder()
        .proxy(proxy)
        .timeout(Duration::from_secs(10))
        .build()
        .map_err(|e| server_err(e.to_string()))?;

    let target = "http://httpbin.org/get?beacon_proxy_test=1";
    let resp = client
        .get(target)
        .header("X-Beacon-Test", "proxy-self-check")
        .send()
        .await
        .map_err(|e| bad(format!("Proxy test request failed: {e}")))?;
    let status = resp.status().as_u16();
    Ok(Json(json!({
        "status": "ok",
        "http_status": status,
        "target": target,
        "proxy": proxy_addr,
    })))
}

async fn download_ca_cert(State(state): State<ProxyState>) -> impl IntoResponse {
    let pem = state.mitm_ca.ca_cert_pem().to_string();
    (
        [
            (header::CONTENT_TYPE, "application/x-x509-ca-cert"),
            (header::CONTENT_DISPOSITION, "attachment; filename=\"beacon-proxy-ca.crt\""),
        ],
        pem,
    )
}

async fn capture_stop(State(state): State<ProxyState>) -> ApiResult {
    let stopped = state.controller.stop();
    Ok(Json(json!({ "running": false, "stopped": stopped })))
}

async fn list_exchanges(
    State(state): State<ProxyState>,
    Query(q): Query<HashMap<String, String>>,
) -> ApiResult {
    let host = q.get("host").map(String::as_str);
    let method = q.get("method").map(String::as_str);
    let search = q.get("q").map(String::as_str);
    let limit = q
        .get("limit")
        .and_then(|v| v.parse::<usize>().ok())
        .unwrap_or(100);
    let items = state
        .store
        .list_exchanges(host, method, search, limit)
        .map_err(server_err)?;
    Ok(Json(json!({ "exchanges": items })))
}

async fn get_exchange(
    State(state): State<ProxyState>,
    Path(id): Path<String>,
) -> ApiResult {
    let detail = state
        .store
        .get_exchange(&id)
        .map_err(server_err)?
        .ok_or_else(|| (StatusCode::NOT_FOUND, Json(json!({ "detail": "Exchange not found" }))))?;
    Ok(Json(serde_json::to_value(detail).unwrap_or(json!({}))))
}

async fn clear_exchanges(State(state): State<ProxyState>) -> ApiResult {
    state.store.clear_exchanges().map_err(server_err)?;
    Ok(Json(json!({ "status": "cleared" })))
}

#[derive(Deserialize, Default)]
struct ReplayOverrides {
    method: Option<String>,
    url: Option<String>,
    headers: Option<HashMap<String, String>>,
    body: Option<String>,
}

async fn replay_exchange(
    State(state): State<ProxyState>,
    Path(id): Path<String>,
    body: Option<Json<ReplayOverrides>>,
) -> ApiResult {
    let orig = state
        .store
        .get_exchange(&id)
        .map_err(server_err)?
        .ok_or_else(|| (StatusCode::NOT_FOUND, Json(json!({ "detail": "Exchange not found" }))))?;
    let ov = body.map(|b| b.0).unwrap_or_default();

    let method = ov.method.unwrap_or(orig.summary.method);
    let url = ov.url.unwrap_or(orig.summary.url);
    let headers = ov.headers.unwrap_or(orig.req_headers);
    let req_body = ov.body.unwrap_or(orig.req_body).into_bytes();

    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(20))
        .build()
        .map_err(|e| server_err(e.to_string()))?;
    let req_method = reqwest::Method::from_bytes(method.as_bytes()).unwrap_or(reqwest::Method::GET);
    let mut builder = client.request(req_method, &url);
    for (k, v) in &headers {
        if !k.eq_ignore_ascii_case("host") && !k.eq_ignore_ascii_case("content-length") {
            builder = builder.header(k.as_str(), v.as_str());
        }
    }
    if !req_body.is_empty() {
        builder = builder.body(req_body.clone());
    }

    let started = Instant::now();
    let resp = builder.send().await.map_err(|e| bad(format!("Replay failed: {e}")))?;
    let status = resp.status().as_u16();
    let mut resp_headers = HashMap::new();
    for (k, v) in resp.headers() {
        if let Ok(s) = v.to_str() {
            resp_headers.insert(k.as_str().to_string(), s.to_string());
        }
    }
    let resp_bytes = resp.bytes().await.unwrap_or_default().to_vec();
    let duration_ms = started.elapsed().as_millis() as u64;
    let host = Url::parse(&url)
        .ok()
        .and_then(|u| u.host_str().map(str::to_string))
        .unwrap_or_default();
    let ct = resp_headers
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case("content-type"))
        .map(|(_, v)| v.clone())
        .unwrap_or_default();
    let new_id = Uuid::new_v4().to_string();
    let _ = state.store.record_exchange(
        &new_id,
        &host,
        &method,
        &url,
        status,
        &ct,
        &headers,
        &req_body,
        &resp_headers,
        &resp_bytes,
        duration_ms,
        &[],
    );

    Ok(Json(json!({
        "replay_id": new_id,
        "status": status,
        "duration_ms": duration_ms,
        "headers": resp_headers,
        "body": String::from_utf8_lossy(&resp_bytes),
    })))
}

async fn export_har(
    State(state): State<ProxyState>,
    Query(q): Query<HashMap<String, String>>,
) -> ApiResult {
    let limit = q
        .get("limit")
        .and_then(|v| v.parse::<usize>().ok())
        .unwrap_or(200);
    let har = state.store.export_har(limit).map_err(server_err)?;
    Ok(Json(har))
}

async fn list_rules(State(state): State<ProxyState>) -> ApiResult {
    let rules = state.store.list_rules().map_err(server_err)?;
    Ok(Json(json!({ "rules": rules })))
}

async fn create_rule(
    State(state): State<ProxyState>,
    Json(mut rule): Json<RewriteRule>,
) -> ApiResult {
    rule.id = 0;
    validate_rule(&rule).map_err(bad)?;
    let saved = state.store.save_rule(rule).map_err(server_err)?;
    Ok(Json(json!({ "rule": saved })))
}

async fn update_rule(
    State(state): State<ProxyState>,
    Path(id): Path<i64>,
    Json(mut rule): Json<RewriteRule>,
) -> ApiResult {
    rule.id = id;
    validate_rule(&rule).map_err(bad)?;
    let saved = state.store.save_rule(rule).map_err(server_err)?;
    Ok(Json(json!({ "rule": saved })))
}

async fn delete_rule(State(state): State<ProxyState>, Path(id): Path<i64>) -> ApiResult {
    state.store.delete_rule(id).map_err(server_err)?;
    Ok(Json(json!({ "status": "deleted", "id": id })))
}

async fn search_exchanges(
    State(state): State<ProxyState>,
    Query(q): Query<HashMap<String, String>>,
) -> ApiResult {
    let needle = q.get("q").map(String::as_str).unwrap_or("");
    let limit = q
        .get("limit")
        .and_then(|v| v.parse::<usize>().ok())
        .unwrap_or(100);
    let items = state.store.search_bodies(needle, limit).map_err(server_err)?;
    Ok(Json(json!({ "exchanges": items })))
}

async fn socks5_status(State(state): State<ProxyState>) -> ApiResult {
    let (running, addr, connections) = state.socks5.status();
    Ok(Json(json!({ "running": running, "addr": addr, "connections": connections })))
}

#[derive(Deserialize)]
struct StartSocks5Req {
    #[serde(default = "default_socks_port")]
    port: u16,
}

fn default_socks_port() -> u16 {
    1080
}

async fn socks5_start(
    State(state): State<ProxyState>,
    body: Option<Json<StartSocks5Req>>,
) -> ApiResult {
    let port = body.map(|b| b.port).unwrap_or(1080);
    let addr = state.socks5.start(port).await.map_err(bad)?;
    Ok(Json(json!({ "running": true, "addr": addr })))
}

async fn socks5_stop(State(state): State<ProxyState>) -> ApiResult {
    let stopped = state.socks5.stop();
    Ok(Json(json!({ "running": false, "stopped": stopped })))
}

pub fn proxy_router(state: ProxyState) -> Router {
    Router::new()
        .route("/proxy/capture/status", get(capture_status))
        .route("/proxy/capture/start", post(capture_start))
        .route("/proxy/capture/stop", post(capture_stop))
        .route("/proxy/capture/test", post(capture_test))
        .route(
            "/proxy/capture/exchanges",
            get(list_exchanges).delete(clear_exchanges),
        )
        .route("/proxy/capture/search", get(search_exchanges))
        .route("/proxy/capture/exchanges/:id", get(get_exchange))
        .route("/proxy/capture/exchanges/:id/replay", post(replay_exchange))
        .route("/proxy/capture/export/har", get(export_har))
        .route("/proxy/ca.crt", get(download_ca_cert))
        .route("/proxy/socks5/status", get(socks5_status))
        .route("/proxy/socks5/start", post(socks5_start))
        .route("/proxy/socks5/stop", post(socks5_stop))
        .route("/proxy/rules", get(list_rules).post(create_rule))
        .route("/proxy/rules/:id", put(update_rule).delete(delete_rule))
        .with_state(state)
}

#[cfg(test)]
mod tests {
    use super::*;
    use rewrite::{apply_request_rules, apply_response_rules, Action, Matchers, MutableRequest, MutableResponse, Phase};

    #[test]
    fn rewrite_rules_transform_request_and_response() {
        let req_rule = RewriteRule {
            id: 1,
            name: "Inject auth header".into(),
            enabled: true,
            phase: Phase::Request,
            priority: 1,
            matchers: Matchers {
                methods: vec!["GET".into()],
                host: "*.example.com".into(),
                ..Matchers::default()
            },
            actions: vec![Action {
                action_type: "set_header".into(),
                name: "X-Beacon-Test".into(),
                regex: String::new(),
                value: "ok".into(),
                sensitive: false,
            }],
            note: String::new(),
        };
        validate_rule(&req_rule).unwrap();

        let mut m_req = MutableRequest {
            method: "GET".into(),
            url: "https://api.example.com/v1/items".into(),
            headers: HashMap::new(),
            body: Vec::new(),
        };
        let traces = apply_request_rules(&[req_rule], &mut m_req);
        assert_eq!(traces.len(), 1);
        assert!(traces[0].applied);
        assert_eq!(m_req.headers.get("X-Beacon-Test").map(String::as_str), Some("ok"));

        let resp_rule = RewriteRule {
            id: 2,
            name: "Mask error body".into(),
            enabled: true,
            phase: Phase::Response,
            priority: 1,
            matchers: Matchers {
                status: vec!["5xx".into()],
                ..Matchers::default()
            },
            actions: vec![Action {
                action_type: "set_status".into(),
                name: String::new(),
                regex: String::new(),
                value: "200".into(),
                sensitive: false,
            }],
            note: String::new(),
        };
        let mut m_resp = MutableResponse {
            status: 502,
            headers: HashMap::new(),
            body: b"bad gateway".to_vec(),
        };
        let rtraces = apply_response_rules(&[resp_rule], &m_req, &mut m_resp);
        assert!(rtraces[0].applied);
        assert_eq!(m_resp.status, 200);
    }

    #[test]
    fn traffic_store_records_and_exports_har() {
        let dir = std::env::temp_dir().join(format!("beacon-proxy-test-{}", uuid::Uuid::new_v4()));
        let store = TrafficStore::open(&dir).unwrap();
        store
            .record_exchange(
                "ex-1",
                "api.example.com",
                "POST",
                "https://api.example.com/login",
                200,
                "application/json",
                &HashMap::new(),
                b"{\"u\":\"a\"}",
                &HashMap::new(),
                b"{\"ok\":true}",
                42,
                &[],
            )
            .unwrap();
        let list = store.list_exchanges(None, None, Some("login"), 50).unwrap();
        assert_eq!(list.len(), 1);
        let har = store.export_har(50).unwrap();
        assert_eq!(har["log"]["entries"].as_array().unwrap().len(), 1);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn mitm_ca_generates_root_and_leaf_configs() {
        let dir = std::env::temp_dir().join(format!("beacon-ca-test-{}", uuid::Uuid::new_v4()));
        let ca = MitmCa::load_or_create(&dir).unwrap();
        assert!(ca.ca_cert_pem().contains("BEGIN CERTIFICATE"));
        let cfg1 = ca.server_config_for_host("api.example.com:443").unwrap();
        let cfg2 = ca.server_config_for_host("api.example.com").unwrap();
        assert!(Arc::ptr_eq(&cfg1, &cfg2));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
