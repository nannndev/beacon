//! WebSocket endpoints through the HTTP API, against a small echo server.

use axum::extract::ws::{Message, WebSocketUpgrade};
use axum::{routing::get, Router};
use beacon_server::{app_router, state::AppState};
use serde_json::{json, Value};
use std::time::Duration;

async fn serve(app: Router) -> String {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    addr.to_string()
}

async fn echo(upgrade: WebSocketUpgrade) -> axum::response::Response {
    upgrade.on_upgrade(|mut socket| async move {
        while let Some(Ok(msg)) = socket.recv().await {
            if matches!(msg, Message::Text(_) | Message::Binary(_)) && socket.send(msg).await.is_err() {
                return;
            }
        }
    })
}

#[tokio::test(flavor = "multi_thread")]
async fn send_run_and_scenario_use_the_websocket() {
    std::env::set_var("BEACON_DATA_DIR", std::env::temp_dir().join(format!("beacon-ws-{}", std::process::id())));
    let target = serve(Router::new().route("/echo", get(echo))).await;
    let base = format!("http://{}", serve(app_router(AppState::new())).await);
    let http = reqwest::Client::builder().no_proxy().build().unwrap();
    let post = |path: &str, body: Value| {
        let req = http.post(format!("{base}{path}")).json(&body);
        async move { req.send().await.unwrap().json::<Value>().await.unwrap() }
    };
    let finished = |path: String| {
        let (http, url) = (http.clone(), format!("{base}{path}"));
        async move {
            for _ in 0..200 {
                let s: Value = http.get(&url).send().await.unwrap().json().await.unwrap();
                if s["status"] != "running" {
                    return s;
                }
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
            panic!("{url} never finished");
        }
    };

    post("/projects", json!({ "name": "live" })).await;
    let endpoint = json!({
        "name": "echo", "url": format!("ws://{target}/echo"), "method": "GET", "target_type": "websocket",
        "ws_message": "{\"n\":1}", "assertions": [{ "type": "jsonpath", "path": "n", "op": "eq", "value": 1 }],
    });
    let id = post("/tests", endpoint).await["id"].as_str().unwrap().to_string();

    let sent = post("/send", json!({ "test_id": id })).await;
    assert_eq!((&sent["ok"], &sent["passed"], &sent["target_type"]), (&json!(true), &json!(true), &json!("websocket")), "{sent}");
    assert_eq!((&sent["ws_sent"], &sent["ws_received_type"], &sent["ws_raw_bytes"]), (&json!("{\"n\":1}"), &json!("text"), &json!(7)), "{sent}");

    let mut broken = json!({ "test_id": id });
    broken["draft"] = json!({ "name": "echo", "url": format!("ws://{target}/missing"), "method": "GET", "target_type": "websocket" });
    let failed = post("/send", broken).await;
    assert_eq!((&failed["ok"], &failed["phase"]), (&json!(false), &json!("connect")), "{failed}");
    assert!(failed["error"].as_str().unwrap().contains("HTTP 404"), "{failed}");

    let run = post("/run", json!({ "test_id": id, "mode": "websocket", "concurrency": 2, "max_requests": 7, "delay": 0.001 })).await;
    let done = finished(format!("/status/{}", run["run_id"].as_str().unwrap())).await;
    let stats = &done["stats"];
    assert_eq!((&stats["success"], &stats["ws_messages_received"], &stats["ws_disconnects"]), (&json!(7), &json!(7), &json!(0)), "{done}");

    let scenario = post("/scenario", json!({ "test_ids": [id, id] })).await;
    assert_eq!(scenario["steps"].as_array().map(|s| s.iter().filter(|s| s["ok"] == true && s["passed"] == true).count()), Some(2), "{scenario}");
}
