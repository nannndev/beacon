use crate::history::{RunStart, StepStart};
use crate::routes::history::scalar_config;
use crate::run_scope::RunScope;
use crate::state::{ActiveRun, AppState};
use axum::{
    extract::{Path, State},
    http::StatusCode,
    response::Json,
};
use beacon_core::{APITester, EndpointTest};
use chrono::Local;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::Arc;
use uuid::Uuid;

pub async fn send_single(
    State(state): State<AppState>,
    Json(payload): Json<Value>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let test_id = match payload.get("test_id").and_then(|v| v.as_str()) {
        Some(id) => id.to_string(),
        None => {
            return Err((
                StatusCode::BAD_REQUEST,
                Json(json!({ "detail": "Missing required field: test_id" })),
            ));
        }
    };

    let scope = RunScope::resolve(&state, &payload)?;
    let mut test = match scope.find_test(&test_id) {
        Some(t) => t,
        None => {
            return Err((
                StatusCode::NOT_FOUND,
                Json(json!({ "detail": "Endpoint not found" })),
            ));
        }
    };

    let inherited_auth = test.inherited_auth.clone();
    if let Some(draft) = payload.get("draft").and_then(|d| d.as_object()) {
        let mut test_json = serde_json::to_value(&test).unwrap_or(json!({}));
        if let Some(obj) = test_json.as_object_mut() {
            for (k, v) in draft {
                if !v.is_null() && k != "id" {
                    obj.insert(k.clone(), v.clone());
                }
            }
        }
        // Silently falling back to the saved version would send something other than what is on screen.
        match serde_json::from_value::<EndpointTest>(test_json) {
            Ok(merged) => test = merged,
            Err(err) => {
                return Err((
                    StatusCode::BAD_REQUEST,
                    Json(json!({ "detail": format!("Unsaved request is invalid: {err}") })),
                ));
            }
        }
        test.inherited_auth = inherited_auth;
    }

    let tester = APITester::new(test, scope.config.clone(), 1, 0, 1, None);
    let websocket = tester.test.target_type == "websocket";
    let result = if websocket {
        tester.execute_ws().await.map_err(|e| (e.message, Some(e.phase)))
    } else {
        tester.execute_single().await.map_err(|e| (e, None))
    };
    let output = match result {
        Ok(out) => out,
        Err((err, phase)) => {
            let mut failed = json!({
                "ok": false,
                "error": err,
                "status": 0,
                "time_ms": 0,
                "target": "",
                "headers": {},
                "body": "",
                "json": Value::Null,
                "assertions": [],
                "extracted": [],
                "passed": false,
            });
            if let Some(phase) = phase {
                failed["phase"] = json!(phase);
                failed["target_type"] = json!("websocket");
                failed["target"] = json!(tester.test.url);
            }
            crate::sends::record(&test_id, &failed);
            return Ok(Json(failed));
        }
    };

    if !output.extracted.is_empty() {
        scope.store_extracted(&state, &output.extracted);
        let mut store = state.store.write();
        let _ = store.save();
    }

    let all_passed = if output.assertions.is_empty() {
        None
    } else {
        Some(output.assertions.iter().all(|a| a.ok))
    };

    let mut res_json = json!({
        "ok": output.status >= 200 && output.status < 400,
        "status": output.status,
        "time_ms": output.time_ms,
        "size_bytes": output.body.len(),
        "target": output.target_url,
        "target_url": output.target_url,
        "method": output.method,
        "headers": output.headers,
        "body": output.body,
        "json": output.json,
        "assertions": output.assertions,
        "extracted": output.extracted,
        "rate_limited": output.rate_limited,
        // Non-fatal pre-request script failure; the request still ran.
        "error": output.error,
        "passed": all_passed,
        "attempts": 1,
    });
    if let Some(ws) = &output.ws {
        let details = json!({
            "target_type": "websocket",
            "ws_message_type": ws.message_type,
            "ws_sent": ws.sent,
            "ws_received_type": ws.received_type,
            "ws_raw_bytes": ws.raw_bytes,
            "recv_ms": ws.recv_ms.round(),
        });
        res_json.as_object_mut().unwrap().extend(details.as_object().unwrap().clone());
    }

    crate::sends::record(&test_id, &res_json);
    Ok(Json(res_json))
}

pub async fn start_run(
    State(state): State<AppState>,
    Json(payload): Json<Value>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let test_id = match payload.get("test_id").and_then(|v| v.as_str()) {
        Some(id) => id.to_string(),
        None => {
            return Err((
                StatusCode::BAD_REQUEST,
                Json(json!({ "detail": "Missing required field: test_id" })),
            ));
        }
    };

    let scope = RunScope::resolve(&state, &payload)?;
    let test = match scope.find_test(&test_id) {
        Some(t) => t,
        None => {
            return Err((
                StatusCode::NOT_FOUND,
                Json(json!({ "detail": "Endpoint not found" })),
            ));
        }
    };

    let concurrency = payload
        .get("concurrency")
        .and_then(|v| v.as_u64())
        .unwrap_or(1) as usize;
    let delay_s = payload
        .get("delay")
        .and_then(|v| v.as_f64())
        .unwrap_or(0.1);
    let use_min_delay = payload
        .get("use_min_delay")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let delay_ms = if use_min_delay { 1 } else { (delay_s * 1000.0) as u64 };
    let max_requests = payload
        .get("max_requests")
        .and_then(|v| v.as_u64())
        .unwrap_or(100);
    let mode = payload
        .get("mode")
        .and_then(|v| v.as_str())
        .unwrap_or("load")
        .to_string();

    let run_id = Uuid::new_v4().simple().to_string()[..16].to_string();
    let active_run = Arc::new(ActiveRun::new(run_id.clone(), test_id, scope.project_id.clone()));

    {
        let mut runs = state.runs.write();
        runs.insert(run_id.clone(), Arc::clone(&active_run));
    }

    // Grouped runs (Run All / folder) join a history row created by /history/groups;
    // standalone runs get their own row.
    let grouped = payload.get("history_id").and_then(|v| v.as_str()).filter(|s| !s.is_empty()).map(str::to_string);
    let history_id = grouped.clone().unwrap_or_else(|| run_id.clone());
    let step_index = payload.get("history_step_index").and_then(|v| v.as_i64()).unwrap_or(0);
    let history_persisted = if grouped.is_some() {
        true
    } else {
        let mut snapshot = scalar_config(&payload);
        snapshot.insert("mode".into(), json!(mode));
        snapshot.insert("method".into(), json!(test.method));
        snapshot.insert("url_template".into(), json!(test.url));
        snapshot.insert("target_type".into(), json!(test.target_type));
        state.history.start(
            RunStart {
                id: history_id.clone(),
                project_id: scope.project_id.clone(),
                project_name: scope.project_name.clone(),
                source_type: "endpoint".into(),
                target_id: Some(test.id.clone()),
                target_name: test.name.clone(),
                mode: mode.clone(),
                config_snapshot: Value::Object(snapshot),
            },
            vec![StepStart { sequence: step_index, endpoint_id: test.id.clone(), endpoint_name: test.name.clone(), method: test.method.clone(), url_template: test.url.clone() }],
        )
    };

    let run_clone = Arc::clone(&active_run);
    let state_clone = state.clone();
    let run_id_clone = run_id.clone();

    let mode_clone = mode.clone();
    let test_name = test.name.clone();
    let history_id_clone = history_id.clone();
    tokio::spawn(async move {
        let tester = APITester::new(
            test,
            scope.config.clone(),
            concurrency,
            delay_ms,
            max_requests,
            Some(Arc::clone(&run_clone.stop_flag)),
        );

        let push_log = |run: &ActiveRun, state: &AppState, rid: &str, message: String| {
            let entry = format!("[{}] {}", Local::now().format("%H:%M:%S"), message);
            {
                let mut log_lock = run.logs.write();
                log_lock.push(entry.clone());
                if log_lock.len() > 100 {
                    log_lock.remove(0);
                }
            }
            state.broadcast_ws(json!({ "type": "log", "run_id": rid, "message": entry }));
        };

        // `delay` arrives in seconds; the tester takes the same body via `params`.
        let mut params = payload.clone();
        if use_min_delay {
            params["delay"] = json!(0.001);
        }

        let mut extracted_any = false;
        let snap = tester
            .run_mode(
                &mode_clone,
                &params,
                &mut |snap, maybe_output| {
                    let snap_val = serde_json::to_value(snap).unwrap_or(json!({}));
                    state_clone.history.record_stats(&history_id_clone, step_index, [snap.attempts as i64, snap.success as i64, snap.rate_limited as i64, snap.errors as i64]);
                    *run_clone.stats.write() = snap_val.clone();
                    state_clone.broadcast_ws(json!({ "type": "stats", "run_id": run_id_clone, "stats": snap_val }));

                    if let Some(out) = maybe_output {
                        if !out.extracted.is_empty() {
                            scope.store_extracted(&state_clone, &out.extracted);
                            extracted_any = true;
                        }
                        state_clone.history.record_response(&history_id_clone, step_index, Some(out.status), Some(out.time_ms), out.rate_limited, false, out.error.as_deref());
                        let out_val = serde_json::to_value(out).unwrap_or(json!({}));
                        {
                            let mut resp_lock = run_clone.responses.write();
                            resp_lock.push(out_val.clone());
                            if resp_lock.len() > 100 {
                                resp_lock.remove(0);
                            }
                        }
                        state_clone.broadcast_ws(json!({ "type": "response", "run_id": run_id_clone, "response": out_val }));
                        push_log(
                            &run_clone,
                            &state_clone,
                            &run_id_clone,
                            format!("{} {} -> {} ({:.0}ms)", out.method, out.target_url, out.status, out.time_ms),
                        );
                    }
                },
                &mut |line| push_log(&run_clone, &state_clone, &run_id_clone, line),
            )
            .await;

        if extracted_any {
            let _ = state_clone.store.write().save();
        }

        let stopped = run_clone.stop_flag.load(std::sync::atomic::Ordering::Relaxed);
        let outcome = if stopped { "stopped" } else { "completed" };
        state_clone.history.finish_step(&history_id_clone, step_index, outcome);
        if grouped.is_none() {
            state_clone.history.finish_run(&history_id_clone, outcome);
        }
        let final_snap = serde_json::to_value(&snap).unwrap_or(json!({}));
        crate::notify::notify_project(&state_clone, &scope.project_id, &test_name, &mode_clone, &final_snap, outcome);
        *run_clone.stats.write() = final_snap.clone();
        *run_clone.status.write() = if stopped { "stopped" } else { "finished" }.into();

        state_clone.broadcast_ws(json!({ "type": "stats", "run_id": run_id_clone, "stats": final_snap }));
        // The frontend ends a run when it sees a log line containing "run_finished".
        state_clone.broadcast_ws(json!({ "type": "log", "run_id": run_id_clone, "message": "run_finished" }));
        state_clone.broadcast_ws(json!({
            "type": "run_finished",
            "run_id": run_id_clone,
            "status": if stopped { "stopped" } else { "finished" }
        }));
    });

    Ok(Json(json!({
        "run_id": run_id,
        "mode": mode,
        "history_id": if history_persisted { json!(history_id) } else { Value::Null }
    })))
}

pub async fn get_status(
    State(state): State<AppState>,
    Path(run_id): Path<String>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let runs = state.runs.read();
    let run = match runs.get(&run_id) {
        Some(r) => Arc::clone(r),
        None => {
            return Err((
                StatusCode::NOT_FOUND,
                Json(json!({ "detail": "Run not found" })),
            ));
        }
    };

    let status = run.status.read().clone();
    let stats = run.stats.read().clone();
    let logs = run.logs.read().clone();
    let responses = run.responses.read().clone();
    let progress = run.progress.read().clone();
    let scenario_steps = run.scenario_steps.read().clone();
    let recent_events = run.recent_events.read().clone();
    let failure = run.failure.read().clone();
    let result = run.result.read().clone();

    Ok(Json(json!({
        "status": status,
        "project_id": run.project_id,
        "stats": stats,
        "logs": logs,
        "responses": responses,
        "result": result,
        "progress": progress,
        "scenario_steps": scenario_steps,
        "recent_events": recent_events,
        "failure": failure,
    })))
}

pub async fn stop_run(State(state): State<AppState>, Path(run_id): Path<String>) -> Json<Value> {
    let runs = state.runs.read();
    if let Some(run) = runs.get(&run_id) {
        run.stop();
    }
    Json(json!({ "status": "stopping" }))
}

pub async fn proxy_request(
    Json(payload): Json<Value>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let url = match payload.get("url").and_then(|v| v.as_str()) {
        Some(u) => u,
        None => {
            return Err((
                StatusCode::BAD_REQUEST,
                Json(json!({ "detail": "Missing required field: url" })),
            ));
        }
    };

    let method_str = payload
        .get("method")
        .and_then(|v| v.as_str())
        .unwrap_or("GET")
        .to_uppercase();

    let client = reqwest::Client::new();
    let method = match method_str.as_str() {
        "POST" => reqwest::Method::POST,
        "PUT" => reqwest::Method::PUT,
        "DELETE" => reqwest::Method::DELETE,
        "PATCH" => reqwest::Method::PATCH,
        "HEAD" => reqwest::Method::HEAD,
        "OPTIONS" => reqwest::Method::OPTIONS,
        _ => reqwest::Method::GET,
    };

    let mut req = client.request(method, url);
    if let Some(headers) = payload.get("headers").and_then(|h| h.as_object()) {
        for (k, v) in headers {
            if let Some(val_str) = v.as_str() {
                req = req.header(k, val_str);
            }
        }
    }

    if let Some(body) = payload.get("payload") {
        if !body.is_null() {
            req = req.json(body);
        }
    }

    let start = std::time::Instant::now();
    match req.send().await {
        Ok(resp) => {
            let status = resp.status().as_u16();
            let mut headers_map = HashMap::new();
            for (k, v) in resp.headers() {
                if let Ok(val) = v.to_str() {
                    headers_map.insert(k.as_str().to_string(), val.to_string());
                }
            }
            let text = resp.text().await.unwrap_or_default();
            let parsed_json = serde_json::from_str::<Value>(&text).ok();
            let elapsed = start.elapsed().as_millis() as f64;

            Ok(Json(json!({
                "ok": status >= 200 && status < 400,
                "status": status,
                "time_ms": elapsed,
                "headers": headers_map,
                "body": text,
                "json": parsed_json,
                "target": url,
            })))
        }
        Err(e) => Err((
            StatusCode::BAD_GATEWAY,
            Json(json!({ "detail": format!("Proxy request failed: {}", beacon_core::transport::describe_error(&e)) })),
        )),
    }
}
