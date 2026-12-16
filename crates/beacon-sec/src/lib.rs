//! Beacon Security Engine (`beacon-sec`): scope guardrails, budgets,
//! two linked graphs (Asset + Exploration), evidence receipt vault,
//! findings/report export, and autonomous security probe orchestration.

pub mod budget;
pub mod evidence;
pub mod guard;
pub mod ingest;
pub mod orchestrator;
pub mod report;
pub mod store;

use axum::{
    extract::{Path, Query, State},
    http::StatusCode,
    response::{IntoResponse, Json},
    routing::{delete, get, patch, post},
    Router,
};
use beacon_gateway::GatewayEngine;
use evidence::EvidenceStore;
use guard::TargetScope;
use parking_lot::Mutex;
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;
use store::SecStore;

#[derive(Clone)]
pub struct SecState {
    pub store: Arc<SecStore>,
    pub evidence: EvidenceStore,
    pub gateway: GatewayEngine,
    pub cancel_flags: Arc<Mutex<HashMap<String, Arc<AtomicBool>>>>,
}

impl SecState {
    pub fn new(data_dir: impl AsRef<std::path::Path>, gateway: GatewayEngine) -> Result<Self, String> {
        let store = Arc::new(SecStore::open(&data_dir)?);
        let evidence = EvidenceStore::new(&data_dir);
        Ok(Self {
            store,
            evidence,
            gateway,
            cancel_flags: Arc::new(Mutex::new(HashMap::new())),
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

#[derive(Deserialize)]
pub struct CreateTaskReq {
    pub name: Option<String>,
    pub goal: String,
    pub target_url: String,
    #[serde(default)]
    pub scope: TargetScope,
    #[serde(default = "default_true")]
    pub run_immediately: bool,
}

fn default_true() -> bool {
    true
}

async fn list_tasks(State(state): State<SecState>) -> ApiResult {
    let tasks = state.store.list_tasks().map_err(server_err)?;
    Ok(Json(json!({ "tasks": tasks })))
}

async fn create_task(State(state): State<SecState>, Json(body): Json<CreateTaskReq>) -> ApiResult {
    if body.target_url.trim().is_empty() {
        return Err(bad("target_url is required"));
    }
    if body.goal.trim().is_empty() {
        return Err(bad("goal is required"));
    }
    let name = body
        .name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(body.target_url.trim());
    let task = state
        .store
        .create_task(name, &body.goal, &body.target_url, body.scope.clone())
        .map_err(server_err)?;

    if body.run_immediately {
        let st = Arc::clone(&state.store);
        let ev = state.evidence.clone();
        let gw = state.gateway.clone();
        let tid = task.id.clone();
        let url = task.target_url.clone();
        let goal = task.goal.clone();
        let scope = task.scope.clone();
        let cancel_flag = Arc::new(AtomicBool::new(false));
        state
            .cancel_flags
            .lock()
            .insert(tid.clone(), Arc::clone(&cancel_flag));
        let flags_map = Arc::clone(&state.cancel_flags);
        let tid_cleanup = tid.clone();
        tokio::spawn(async move {
            orchestrator::run_security_task(st, ev, gw, tid, url, goal, scope, cancel_flag).await;
            flags_map.lock().remove(&tid_cleanup);
        });
    }

    Ok(Json(json!({ "task": task })))
}

async fn get_task_graph(
    State(state): State<SecState>,
    Path(task_id): Path<String>,
) -> ApiResult {
    let task = state
        .store
        .get_task(&task_id)
        .map_err(server_err)?
        .ok_or_else(|| (StatusCode::NOT_FOUND, Json(json!({ "detail": "Task not found" }))))?;
    let (assets, explorations, anchors) = state.store.task_graph(&task_id).map_err(server_err)?;
    Ok(Json(json!({
        "task": task,
        "assets": assets,
        "explorations": explorations,
        "anchors": anchors,
    })))
}

async fn list_findings(
    State(state): State<SecState>,
    Query(q): Query<HashMap<String, String>>,
) -> ApiResult {
    let task_id = q.get("task_id").map(String::as_str);
    let findings = state.store.list_findings(task_id).map_err(server_err)?;
    Ok(Json(json!({ "findings": findings })))
}

#[derive(Deserialize)]
pub struct UpdateFindingStatusReq {
    pub status: String,
}

async fn update_finding_status(
    State(state): State<SecState>,
    Path(finding_id): Path<String>,
    Json(body): Json<UpdateFindingStatusReq>,
) -> ApiResult {
    state
        .store
        .update_finding_status(&finding_id, &body.status)
        .map_err(server_err)?;
    Ok(Json(json!({ "status": "updated", "finding_id": finding_id })))
}

async fn export_findings(
    State(state): State<SecState>,
    Query(q): Query<HashMap<String, String>>,
) -> impl IntoResponse {
    let task_id = q.get("task_id").map(String::as_str);
    let format = q.get("format").map(String::as_str).unwrap_or("md");
    let findings = state.store.list_findings(task_id).unwrap_or_default();
    if format == "csv" {
        let csv = report::render_findings_csv(&findings);
        ([(axum::http::header::CONTENT_TYPE, "text/csv; charset=utf-8")], csv).into_response()
    } else {
        let md = report::render_findings_markdown(&findings);
        (
            [(axum::http::header::CONTENT_TYPE, "text/markdown; charset=utf-8")],
            md,
        )
            .into_response()
    }
}

async fn list_approvals(
    State(state): State<SecState>,
    Query(q): Query<HashMap<String, String>>,
) -> ApiResult {
    let task_id = q.get("task_id").map(String::as_str);
    let status = q.get("status").map(String::as_str);
    let approvals = state.store.list_approvals(task_id, status).map_err(server_err)?;
    Ok(Json(json!({ "approvals": approvals })))
}

#[derive(Deserialize)]
struct DecideApprovalReq {
    decision: String,
}

async fn decide_approval(
    State(state): State<SecState>,
    Path(id): Path<String>,
    Json(body): Json<DecideApprovalReq>,
) -> ApiResult {
    state
        .store
        .decide_approval(&id, &body.decision)
        .map_err(server_err)?;
    Ok(Json(json!({ "status": "decided", "id": id, "decision": body.decision })))
}

async fn stop_task(State(state): State<SecState>, Path(task_id): Path<String>) -> ApiResult {
    if let Some(flag) = state.cancel_flags.lock().get(&task_id) {
        flag.store(true, Ordering::Relaxed);
        Ok(Json(json!({ "status": "stopping", "task_id": task_id })))
    } else {
        Ok(Json(json!({ "status": "not_running", "task_id": task_id })))
    }
}

async fn retest_finding(
    State(state): State<SecState>,
    Path(finding_id): Path<String>,
) -> ApiResult {
    let findings = state.store.list_findings(None).map_err(server_err)?;
    let Some(finding) = findings.into_iter().find(|f| f.id == finding_id) else {
        return Err((StatusCode::NOT_FOUND, Json(json!({ "detail": "Finding not found" }))));
    };
    let (method, url, req_headers, req_body) = if let Some(receipt) = finding.receipts.first() {
        let body_bytes = receipt
            .request_body_hash
            .as_deref()
            .and_then(|h| state.evidence.read_blob(h).ok())
            .unwrap_or_default();
        (
            receipt.method.clone(),
            receipt.url.clone(),
            receipt.request_headers.clone(),
            body_bytes,
        )
    } else if !finding.target_url.is_empty() {
        ("GET".to_string(), finding.target_url.clone(), HashMap::new(), Vec::new())
    } else {
        return Err(bad("Finding has no target URL or HTTP receipt to retest"));
    };

    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(15))
        .build()
        .map_err(|e| server_err(e.to_string()))?;
    let req_method = reqwest::Method::from_bytes(method.as_bytes()).unwrap_or(reqwest::Method::GET);
    let mut builder = client.request(req_method, &url);
    for (k, v) in &req_headers {
        builder = builder.header(k.as_str(), v.as_str());
    }
    if !req_body.is_empty() {
        builder = builder.body(req_body);
    }
    let resp = builder
        .send()
        .await
        .map_err(|e| bad(format!("Retest request failed: {e}")))?;
    let status_code = resp.status().as_u16();
    let body_bytes = resp.bytes().await.unwrap_or_default();
    let _ = state.store.update_finding_status(&finding_id, "retested");

    Ok(Json(json!({
        "status": "retested",
        "finding_id": finding_id,
        "http_status": status_code,
        "response_bytes": body_bytes.len(),
    })))
}

async fn get_task_audit(
    State(state): State<SecState>,
    Path(task_id): Path<String>,
) -> ApiResult {
    let entries = state.store.list_audit_log(&task_id).map_err(server_err)?;
    Ok(Json(json!({ "audit": entries })))
}

async fn get_evidence_blob(
    State(state): State<SecState>,
    Path(hash): Path<String>,
) -> impl IntoResponse {
    match state.evidence.read_blob(&hash) {
        Ok(bytes) => (
            [(axum::http::header::CONTENT_TYPE, "text/plain; charset=utf-8")],
            String::from_utf8_lossy(&bytes).to_string(),
        )
            .into_response(),
        Err(e) => (StatusCode::NOT_FOUND, Json(json!({ "detail": e }))).into_response(),
    }
}

async fn delete_task(State(state): State<SecState>, Path(task_id): Path<String>) -> ApiResult {
    if let Some(flag) = state.cancel_flags.lock().remove(&task_id) {
        flag.store(true, Ordering::Relaxed);
    }
    state.store.delete_task(&task_id).map_err(server_err)?;
    Ok(Json(json!({ "status": "deleted", "task_id": task_id })))
}

#[derive(Deserialize)]
struct IngestReq {
    content: String,
    #[serde(default)]
    format: Option<String>,
}

async fn ingest_task_recon(
    State(state): State<SecState>,
    Path(task_id): Path<String>,
    Json(body): Json<IngestReq>,
) -> ApiResult {
    let res = ingest::ingest_recon_output(
        &state.store,
        &task_id,
        body.format.as_deref(),
        &body.content,
    )
    .map_err(bad)?;
    Ok(Json(serde_json::to_value(res).unwrap_or(json!({}))))
}

async fn export_single_finding(
    State(state): State<SecState>,
    Path(finding_id): Path<String>,
) -> impl IntoResponse {
    let findings = state.store.list_findings(None).unwrap_or_default();
    if let Some(f) = findings.into_iter().find(|x| x.id == finding_id) {
        let md = report::render_single_finding_markdown(&f);
        (
            [(axum::http::header::CONTENT_TYPE, "text/markdown; charset=utf-8")],
            md,
        )
            .into_response()
    } else {
        (StatusCode::NOT_FOUND, Json(json!({ "detail": "Finding not found" }))).into_response()
    }
}

#[derive(Deserialize)]
struct NotifyFindingsReq {
    webhook_url: String,
    #[serde(default)]
    task_id: Option<String>,
}

async fn notify_findings(
    State(state): State<SecState>,
    Json(body): Json<NotifyFindingsReq>,
) -> ApiResult {
    let url = body.webhook_url.trim();
    if !url.starts_with("http://") && !url.starts_with("https://") {
        return Err(bad("webhook_url must start with http:// or https://"));
    }
    let findings = state
        .store
        .list_findings(body.task_id.as_deref())
        .map_err(server_err)?;
    let summary_lines: Vec<String> = findings
        .iter()
        .take(10)
        .map(|f| format!("• [{}] {} ({})", f.severity.to_uppercase(), f.name, f.target_url))
        .collect();
    let text = format!(
        "Beacon Security Report ({} findings):\n{}",
        findings.len(),
        if summary_lines.is_empty() {
            "No findings recorded.".to_string()
        } else {
            summary_lines.join("\n")
        }
    );
    let payload = if url.contains("discord.com/api/webhooks") {
        json!({ "content": text })
    } else {
        json!({ "text": text })
    };
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(12))
        .build()
        .map_err(|e| server_err(e.to_string()))?;
    let resp = client
        .post(url)
        .json(&payload)
        .send()
        .await
        .map_err(|e| bad(format!("Webhook delivery failed: {e}")))?;
    Ok(Json(json!({
        "status": "sent",
        "http_status": resp.status().as_u16(),
        "findings_count": findings.len(),
    })))
}

pub fn sec_router(state: SecState) -> Router {
    Router::new()
        .route("/sec/tasks", get(list_tasks).post(create_task))
        .route("/sec/tasks/:id", delete(delete_task))
        .route("/sec/tasks/:id/stop", post(stop_task))
        .route("/sec/tasks/:id/graph", get(get_task_graph))
        .route("/sec/tasks/:id/audit", get(get_task_audit))
        .route("/sec/tasks/:id/ingest", post(ingest_task_recon))
        .route("/sec/findings", get(list_findings))
        .route("/sec/findings/notify", post(notify_findings))
        .route("/sec/findings/:id", patch(update_finding_status))
        .route("/sec/findings/:id/retest", post(retest_finding))
        .route("/sec/findings/:id/export", get(export_single_finding))
        .route("/sec/findings/export", get(export_findings))
        .route("/sec/evidence/:hash", get(get_evidence_blob))
        .route("/sec/approvals", get(list_approvals))
        .route("/sec/approvals/:id/decide", post(decide_approval))
        .with_state(state)
}

#[cfg(test)]
mod tests {
    use super::*;
    use budget::{Budget, BudgetLedger};
    use guard::{GuardAction, SecurityGuard};

    #[test]
    fn guard_blocks_out_of_scope_and_metadata() {
        let g = SecurityGuard::new(TargetScope {
            allowed_hosts: vec!["api.example.com".into()],
            block_private_ips: true,
            ..TargetScope::default()
        });
        assert_eq!(
            g.evaluate_http("probe", "GET", "https://api.example.com/v1/users").action,
            GuardAction::Allow
        );
        assert_eq!(
            g.evaluate_http("probe", "GET", "https://evil.org/steal").action,
            GuardAction::Block
        );
        assert_eq!(
            g.evaluate_http("probe", "GET", "http://169.254.169.254/latest/meta-data").action,
            GuardAction::Block
        );
    }

    #[test]
    fn budget_ledger_enforces_wrapup_reserve() {
        let ledger = BudgetLedger::new(Budget::new(100_000, 10), Budget::new(50_000, 4));
        assert!(ledger.can_dispatch_worker());
        ledger.record_turn(85_000);
        // Remaining 15_000 <= 20_000 min reserve
        assert!(!ledger.can_dispatch_worker());
    }

    #[test]
    fn store_links_graphs_and_evidence_blobs() {
        let dir = std::env::temp_dir().join(format!("beacon-sec-test-{}", uuid::Uuid::new_v4()));
        let store = SecStore::open(&dir).unwrap();
        let ev = EvidenceStore::new(&dir);

        let task = store
            .create_task("API Audit", "Check auth & CORS", "https://api.example.com", TargetScope::default())
            .unwrap();
        let asset = store
            .upsert_asset(&task.id, "endpoint", "GET /me", "GET /me [200]", json!({}))
            .unwrap();
        let exp = store
            .add_exploration(&task.id, None, "Check auth", "GET /me", "completed", "200 OK")
            .unwrap();
        store.link_anchor(&exp.id, &asset.id, "tested").unwrap();

        let (assets, explorations, anchors) = store.task_graph(&task.id).unwrap();
        assert_eq!(assets.len(), 1);
        assert_eq!(explorations.len(), 1);
        assert_eq!(anchors.len(), 1);

        let receipt = ev
            .capture_receipt(
                "f1",
                "GET",
                "https://api.example.com/me",
                HashMap::new(),
                b"",
                200,
                HashMap::new(),
                b"{\"secret\":true}",
                "Exposed response",
            )
            .unwrap();
        assert!(receipt.response_body_hash.is_some());
        let blob = ev.read_blob(receipt.response_body_hash.as_deref().unwrap()).unwrap();
        assert_eq!(blob, b"{\"secret\":true}");

        let _ = std::fs::remove_dir_all(&dir);
    }
}
