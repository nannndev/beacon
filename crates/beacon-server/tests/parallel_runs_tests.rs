//! Projects can run at the same time, even against the same host, without
//! sharing sessions or live events.

use axum::http::HeaderMap;
use axum::{routing::get, Router};
use beacon_server::{app_router, state::AppState};
use futures::StreamExt;
use serde_json::{json, Value};
use std::time::Duration;

/// `/<name>/login` sets `session=<name>`; every response echoes the cookie it was sent.
async fn upstream() -> String {
    async fn reply(uri: axum::http::Uri, headers: HeaderMap) -> impl axum::response::IntoResponse {
        tokio::time::sleep(Duration::from_millis(10)).await;
        let name = uri.path().split('/').nth(1).unwrap_or("").to_string();
        let sent = headers.get("cookie").and_then(|v| v.to_str().ok()).unwrap_or("").to_string();
        ([("Set-Cookie", format!("session={name}; Path=/"))], axum::Json(json!({ "sent": sent })))
    }
    serve(Router::new().route("/*path", get(reply))).await
}

async fn serve(app: Router) -> String {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    addr.to_string()
}

struct Api(reqwest::Client, String);

impl Api {
    async fn post(&self, path: &str, body: Value) -> Value {
        let res = self.0.post(format!("http://{}{path}", self.1)).json(&body).send().await.unwrap();
        assert!(res.status().is_success(), "{path}: {}", res.status());
        res.json().await.unwrap()
    }
    async fn status(&self, run: &str) -> Value {
        self.0.get(format!("http://{}/status/{run}", self.1)).send().await.unwrap().json().await.unwrap()
    }
    async fn finished(&self, run: &str) -> Value {
        for _ in 0..200 {
            let s = self.status(run).await;
            if s["status"] != "running" && s["status"] != "stopping" {
                return s;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        panic!("run {run} never finished");
    }
}

// One test so BEACON_DATA_DIR is set exactly once for this process.
#[tokio::test(flavor = "multi_thread")]
async fn projects_run_in_parallel_without_mixing() {
    let dir = std::env::temp_dir().join(format!("beacon-parallel-{}", std::process::id()));
    std::env::set_var("BEACON_DATA_DIR", &dir);
    let target = upstream().await;
    let api = Api(reqwest::Client::builder().no_proxy().build().unwrap(), serve(app_router(AppState::new())).await);

    let mut projects = Vec::new();
    for name in ["a", "b"] {
        let p = api.post("/projects", json!({ "name": name, "base_url": format!("http://{target}/{name}") })).await;
        let t = api.post("/tests", json!({ "name": "login", "url": "/login", "method": "GET" })).await;
        projects.push((p["id"].as_str().unwrap().to_string(), t["id"].as_str().unwrap().to_string()));
    }

    let mut runs = Vec::new();
    for (project, test) in &projects {
        let run = api.post("/run", json!({ "test_id": test, "project_id": project, "max_requests": 40, "delay": 0.01 })).await;
        runs.push(run["run_id"].as_str().unwrap().to_string());
    }
    let (mut socket, _) = tokio_tungstenite::connect_async(format!("ws://{}/ws?run_id={}", api.1, runs[0])).await.unwrap();
    for run in &runs {
        assert_eq!(api.status(run).await["status"], "running", "both runs are active together");
    }

    // Live events: only the requested run, through to its end.
    let events = tokio::time::timeout(Duration::from_secs(10), async {
        let mut seen = 0;
        while let Some(Ok(msg)) = socket.next().await {
            let Ok(event) = serde_json::from_str::<Value>(msg.to_text().unwrap_or("")) else { continue };
            assert_eq!(event["run_id"], runs[0].as_str());
            seen += 1;
            if event["type"] == "run_finished" {
                break;
            }
        }
        seen
    });
    assert!(events.await.expect("run_finished is delivered") > 1);

    // Sessions: after its first response, each project only ever sends its own cookie.
    for (run, name) in runs.iter().zip(["a", "b"]) {
        let status = api.finished(run).await;
        assert_eq!(status["stats"]["success"], 40, "{status}");
        for r in &status["responses"].as_array().unwrap()[1..] {
            assert!(r["body"].as_str().unwrap().contains(&format!("session={name}\"")), "{name}: {}", r["body"]);
        }
    }

    // Stopping one run leaves the other alone; scenarios keep to their project's session too.
    let long = api.post("/run", json!({ "test_id": projects[0].1, "project_id": projects[0].0, "max_requests": 1000, "delay": 0.01 })).await;
    let long = long["run_id"].as_str().unwrap();
    let flow = api.post("/scenario/start", json!({ "test_ids": [projects[1].1], "project_id": projects[1].0, "iterations": 5 })).await;
    let flow = flow["run_id"].as_str().unwrap();
    api.post(&format!("/stop/{long}"), json!({})).await;
    assert_eq!(api.finished(long).await["status"], "stopped");
    assert_eq!(api.finished(flow).await["result"]["passed"], true);

    let jar = std::fs::read_to_string(dir.join("cookies.json")).unwrap();
    let jar: Vec<Value> = serde_json::from_str(&jar).unwrap();
    assert_eq!(jar.len(), 2, "one session per project: {jar:?}");
    for (cookie_name, (project, _)) in ["a", "b"].iter().zip(&projects) {
        assert!(jar.iter().any(|c| c["scope"] == project.as_str() && c["value"] == *cookie_name), "{jar:?}");
    }
    std::fs::remove_dir_all(&dir).ok();
}
