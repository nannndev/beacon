//! Recent single sends, kept so a request can be reopened after the inspector is cleared.
//! Load-test samples stay in run history; this log is only the Send button.

use parking_lot::Mutex;
use serde_json::{json, Value};
use std::path::PathBuf;
use std::sync::LazyLock;
use std::time::{SystemTime, UNIX_EPOCH};

const MAX_ITEMS: usize = 300;
const BODY_CAP: usize = 8_000;

static FILE: LazyLock<Mutex<Option<PathBuf>>> = LazyLock::new(|| Mutex::new(None));

pub fn set_path(path: PathBuf) {
    *FILE.lock() = Some(path);
}

fn load() -> Vec<Value> {
    let Some(path) = FILE.lock().clone() else { return Vec::new() };
    let Ok(text) = std::fs::read_to_string(path) else { return Vec::new() };
    serde_json::from_str(&text).unwrap_or_default()
}

fn save(items: &[Value]) {
    let Some(path) = FILE.lock().clone() else { return };
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    if let Ok(text) = serde_json::to_string(items) {
        let _ = std::fs::write(path, text);
    }
}

fn compact_headers(response: &Value) -> Value {
    let Some(obj) = response.get("headers").and_then(|v| v.as_object()) else {
        return json!({});
    };
    let mut out = serde_json::Map::new();
    for (key, value) in obj.iter().take(40) {
        let mut text = match value {
            Value::String(s) => s.clone(),
            other => other.to_string(),
        };
        if text.len() > 300 {
            text.truncate(300);
        }
        out.insert(key.clone(), Value::String(text));
    }
    Value::Object(out)
}

pub fn record(test_id: &str, response: &Value) {
    if test_id.is_empty() {
        return;
    }
    let mut body = response.get("body").and_then(|v| v.as_str()).unwrap_or("").to_string();
    if body.len() > BODY_CAP {
        body.truncate(BODY_CAP);
    }
    let at = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0);
    let item = json!({
        "at": at,
        "test_id": test_id,
        "ok": response.get("ok").and_then(|v| v.as_bool()).unwrap_or(false),
        "status": response.get("status").and_then(|v| v.as_u64()).unwrap_or(0),
        "time_ms": response.get("time_ms").cloned().unwrap_or(Value::from(0)),
        "target": response.get("target").and_then(|v| v.as_str()).unwrap_or(""),
        "method": response.get("method").and_then(|v| v.as_str()).unwrap_or(""),
        "error": response.get("error").and_then(|v| v.as_str()).unwrap_or(""),
        "headers": compact_headers(response),
        "body": body,
    });
    let mut items = load();
    items.push(item);
    if items.len() > MAX_ITEMS {
        let drop_n = items.len() - MAX_ITEMS;
        items.drain(0..drop_n);
    }
    save(&items);
}

pub fn list(test_id: &str) -> Vec<Value> {
    let mut items: Vec<Value> = load().into_iter().filter(|item| item.get("test_id").and_then(|v| v.as_str()) == Some(test_id)).collect();
    items.reverse();
    items.truncate(30);
    items
}
