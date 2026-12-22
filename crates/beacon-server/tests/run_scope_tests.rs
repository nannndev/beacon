//! Runs belong to the project and environment they were started for, whichever
//! project the user opens while they are in flight.

use axum::body::Body;
use axum::{http::Uri, routing::get, Router};
use beacon_server::{app_router, state::AppState};
use http::{Request, StatusCode};
use http_body_util::BodyExt;
use serde_json::{json, Value};
use std::time::Duration;
use tower::ServiceExt;

async fn call(app: &Router, method: &str, uri: &str, body: Value) -> (StatusCode, Value) {
    let req = Request::builder().uri(uri).method(method).header("Content-Type", "application/json");
    let body = if body.is_null() { Body::empty() } else { Body::from(body.to_string()) };
    let resp = app.clone().oneshot(req.body(body).unwrap()).await.unwrap();
    let status = resp.status();
    let bytes = resp.into_body().collect().await.unwrap().to_bytes();
    (status, serde_json::from_slice(&bytes).unwrap_or(Value::Null))
}

/// Answers `/<name>/...` with `{"token": "token-<name>"}` after a short delay.
async fn upstream() -> String {
    async fn reply(uri: Uri) -> axum::Json<Value> {
        tokio::time::sleep(Duration::from_millis(20)).await;
        let name = uri.path().split('/').nth(1).unwrap_or("").to_string();
        axum::Json(json!({ "token": format!("token-{name}") }))
    }
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, Router::new().route("/*path", get(reply))).await.unwrap() });
    format!("http://{addr}")
}

async fn project(app: &Router, name: &str, base_url: &str) -> (String, String) {
    let (_, p) = call(app, "POST", "/projects", json!({ "name": name, "base_url": base_url })).await;
    let id = p["id"].as_str().unwrap().to_string();
    let (st, t) = call(app, "POST", "/tests", json!({
        "name": format!("{name} login"), "url": "/login", "method": "GET", "extractors": { "tok": "body.token" }
    })).await;
    assert_eq!(st, StatusCode::OK, "{t}");
    (id, t["id"].as_str().unwrap().to_string())
}

async fn finished(app: &Router, run_id: &str) -> Value {
    for _ in 0..200 {
        let (_, s) = call(app, "GET", &format!("/status/{run_id}"), Value::Null).await;
        if s["status"] != "running" {
            return s;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    panic!("run {run_id} never finished");
}

async fn env_var(app: &Router, project_id: &str, env: usize) -> Value {
    let (_, data) = call(app, "GET", "/projects", Value::Null).await;
    let p = data["projects"].as_array().unwrap().iter().find(|p| p["id"] == project_id).unwrap().clone();
    p["environments"][env]["variables"]["tok"].clone()
}

// One test so BEACON_DATA_DIR is set exactly once for this process.
#[tokio::test]
async fn runs_stay_with_their_project() {
    let dir = std::env::temp_dir().join(format!("beacon-run-scope-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    std::env::set_var("BEACON_DATA_DIR", &dir);
    let app = app_router(AppState::new());
    let base = upstream().await;
    let (a, a_test) = project(&app, "a", &format!("{base}/a")).await;
    let (b, _) = project(&app, "b", &format!("{base}/b")).await;

    // Without project_id the active project (b) is used, as before.
    let (st, _) = call(&app, "POST", "/run", json!({ "test_id": a_test, "max_requests": 1 })).await;
    assert_eq!(st, StatusCode::NOT_FOUND);
    let (st, _) = call(&app, "POST", "/run", json!({ "test_id": a_test, "project_id": "nope" })).await;
    assert_eq!(st, StatusCode::NOT_FOUND);

    // A run for a non-active project uses its base URL, history and environment.
    let (st, run) = call(&app, "POST", "/run", json!({ "test_id": a_test, "project_id": a, "max_requests": 1, "delay": 0 })).await;
    assert_eq!(st, StatusCode::OK, "{run}");
    let status = finished(&app, run["run_id"].as_str().unwrap()).await;
    assert_eq!(status["project_id"], a.as_str());
    assert_eq!(status["stats"]["success"], 1, "{status}");
    assert!(status["responses"][0]["target_url"].as_str().unwrap().contains("/a/login"), "{status}");
    let (_, hist) = call(&app, "GET", &format!("/history/{}", run["history_id"].as_str().unwrap()), Value::Null).await;
    assert!(hist.to_string().contains(&a) && !hist.to_string().contains(&b), "{hist}");
    assert_eq!(env_var(&app, &a, 0).await, "token-a");
    assert_eq!(env_var(&app, &b, 0).await, Value::Null, "a's token must not reach b");

    // Grouped (Run All) history can be opened for a non-active project too.
    let (st, group) = call(&app, "POST", "/history/groups", json!({ "source_type": "run_all", "project_id": a, "endpoint_ids": [a_test] })).await;
    assert_eq!(st, StatusCode::OK, "{group}");

    // Extracted before and after switching away: both survive.
    let reset = |app: Router, a: String| async move {
        let (_, data) = call(&app, "GET", "/projects", Value::Null).await;
        let env = data["projects"].as_array().unwrap().iter().find(|p| p["id"] == a.as_str()).unwrap()["environments"][0]["id"].as_str().unwrap().to_string();
        call(&app, "PUT", &format!("/projects/{a}/environments/{env}/variables/tok"), json!({ "value": "old" })).await;
        env
    };
    let env = reset(app.clone(), a.clone()).await;
    call(&app, "POST", &format!("/projects/{a}/switch"), Value::Null).await;
    let (_, run) = call(&app, "POST", "/run", json!({ "test_id": a_test, "max_requests": 8, "delay": 0 })).await;
    call(&app, "POST", &format!("/projects/{b}/switch"), Value::Null).await;
    finished(&app, run["run_id"].as_str().unwrap()).await;
    assert_eq!(env_var(&app, &a, 0).await, "token-a");
    assert_eq!(env_var(&app, &b, 0).await, Value::Null);
    let (_, sw) = call(&app, "POST", &format!("/projects/{a}/switch"), Value::Null).await;
    assert_eq!(sw["config"]["variables"]["tok"], "token-a");
    let disk = std::fs::read_to_string(dir.join("tests.json")).unwrap();
    assert!(disk.contains("token-a"), "extracted value is on disk");

    // Same across environments: the run keeps writing to the one it started in.
    reset(app.clone(), a.clone()).await;
    let (_, run) = call(&app, "POST", "/run", json!({ "test_id": a_test, "max_requests": 8, "delay": 0 })).await;
    let (st, other) = call(&app, "POST", &format!("/projects/{a}/environments"), json!({ "name": "Staging", "base_url": format!("{base}/staging") })).await;
    assert_eq!(st, StatusCode::OK, "{other}");
    finished(&app, run["run_id"].as_str().unwrap()).await;
    assert_eq!(env_var(&app, &a, 0).await, "token-a");
    assert_eq!(env_var(&app, &a, 1).await, Value::Null);
    // A queued step can still name the original environment.
    let (_, run) = call(&app, "POST", "/run", json!({ "test_id": a_test, "project_id": a, "environment_id": env, "max_requests": 1 })).await;
    let status = finished(&app, run["run_id"].as_str().unwrap()).await;
    assert!(status["responses"][0]["target_url"].as_str().unwrap().contains("/a/login"), "{status}");

    // Scenarios follow the same rule.
    call(&app, "POST", &format!("/projects/{b}/switch"), Value::Null).await;
    reset(app.clone(), a.clone()).await;
    let (st, run) = call(&app, "POST", "/scenario/start", json!({ "test_ids": [a_test], "project_id": a, "environment_id": env })).await;
    assert_eq!(st, StatusCode::OK, "{run}");
    let status = finished(&app, run["run_id"].as_str().unwrap()).await;
    assert_eq!(status["result"]["passed"], true, "{status}");
    assert_eq!(env_var(&app, &a, 0).await, "token-a");
    assert_eq!(env_var(&app, &b, 0).await, Value::Null);

    std::fs::remove_dir_all(&dir).ok();
}
