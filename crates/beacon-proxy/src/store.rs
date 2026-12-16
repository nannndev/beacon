//! SQLite traffic index & rewrite rules storage (`traffic.db`)
//! plus HAR 1.2 export (ported from Go `traffic/traffic.go` & `traffic/har.go`).

use crate::rewrite::{Action, Matchers, Phase, RewriteRule, RewriteTrace};
use chrono::Utc;
use parking_lot::Mutex;
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::fs;
use std::path::Path;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ExchangeSummary {
    pub id: String,
    pub ts: i64,
    pub host: String,
    pub method: String,
    pub url: String,
    pub status: u16,
    pub content_type: String,
    pub req_len: usize,
    pub resp_len: usize,
    pub duration_ms: u64,
    pub rewritten: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ExchangeDetail {
    pub summary: ExchangeSummary,
    pub req_headers: HashMap<String, String>,
    pub req_body: String,
    pub resp_headers: HashMap<String, String>,
    pub resp_body: String,
    pub rewrites: Vec<RewriteTrace>,
}

pub struct TrafficStore {
    conn: Mutex<Connection>,
}

impl TrafficStore {
    pub fn open<P: AsRef<Path>>(data_dir: P) -> Result<Self, String> {
        let dir = data_dir.as_ref();
        let _ = fs::create_dir_all(dir);
        let conn = Connection::open(dir.join("traffic.db"))
            .map_err(|e| format!("Failed to open traffic.db: {e}"))?;
        let _ = conn.busy_timeout(std::time::Duration::from_secs(10));
        let store = Self {
            conn: Mutex::new(conn),
        };
        store.init_schema()?;
        Ok(store)
    }

    fn init_schema(&self) -> Result<(), String> {
        self.conn
            .lock()
            .execute_batch(
                "
                PRAGMA busy_timeout = 10000;
                PRAGMA journal_mode = WAL;
                CREATE TABLE IF NOT EXISTS exchanges (
                    id TEXT PRIMARY KEY,
                    ts INTEGER NOT NULL,
                    host TEXT NOT NULL,
                    method TEXT NOT NULL,
                    url TEXT NOT NULL,
                    status INTEGER NOT NULL,
                    content_type TEXT NOT NULL DEFAULT '',
                    req_len INTEGER NOT NULL DEFAULT 0,
                    resp_len INTEGER NOT NULL DEFAULT 0,
                    duration_ms INTEGER NOT NULL DEFAULT 0,
                    rewritten INTEGER NOT NULL DEFAULT 0
                );
                CREATE INDEX IF NOT EXISTS idx_ex_ts ON exchanges(ts DESC);
                CREATE INDEX IF NOT EXISTS idx_ex_host ON exchanges(host);

                CREATE TABLE IF NOT EXISTS exchange_bodies (
                    id TEXT PRIMARY KEY,
                    req_headers_json TEXT NOT NULL,
                    req_body BLOB NOT NULL,
                    resp_headers_json TEXT NOT NULL,
                    resp_body BLOB NOT NULL,
                    rewrites_json TEXT NOT NULL DEFAULT '[]'
                );

                CREATE TABLE IF NOT EXISTS rewrite_rules (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    name TEXT NOT NULL,
                    enabled INTEGER NOT NULL DEFAULT 1,
                    phase TEXT NOT NULL,
                    priority INTEGER NOT NULL DEFAULT 0,
                    matchers_json TEXT NOT NULL,
                    actions_json TEXT NOT NULL,
                    note TEXT NOT NULL DEFAULT ''
                );
                ",
            )
            .map_err(|e| format!("Failed to init traffic.db schema: {e}"))
    }

    #[allow(clippy::too_many_arguments)]
    pub fn record_exchange(
        &self,
        id: &str,
        host: &str,
        method: &str,
        url: &str,
        status: u16,
        content_type: &str,
        req_headers: &HashMap<String, String>,
        req_body: &[u8],
        resp_headers: &HashMap<String, String>,
        resp_body: &[u8],
        duration_ms: u64,
        rewrites: &[RewriteTrace],
    ) -> Result<(), String> {
        let ts = Utc::now().timestamp();
        let rewritten = rewrites.iter().any(|r| r.applied);
        let req_h = serde_json::to_string(req_headers).unwrap_or_else(|_| "{}".into());
        let resp_h = serde_json::to_string(resp_headers).unwrap_or_else(|_| "{}".into());
        let rw_json = serde_json::to_string(rewrites).unwrap_or_else(|_| "[]".into());

        let conn = self.conn.lock();
        conn.execute(
            "INSERT INTO exchanges (id, ts, host, method, url, status, content_type, req_len, resp_len, duration_ms, rewritten)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
            params![
                id,
                ts,
                host,
                method,
                url,
                status as i64,
                content_type,
                req_body.len() as i64,
                resp_body.len() as i64,
                duration_ms as i64,
                if rewritten { 1 } else { 0 }
            ],
        )
        .map_err(|e| format!("Failed to insert exchange: {e}"))?;

        conn.execute(
            "INSERT INTO exchange_bodies (id, req_headers_json, req_body, resp_headers_json, resp_body, rewrites_json)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![id, req_h, req_body, resp_h, resp_body, rw_json],
        )
        .map_err(|e| format!("Failed to insert exchange body: {e}"))?;

        Ok(())
    }

    pub fn list_exchanges(
        &self,
        host: Option<&str>,
        method: Option<&str>,
        q: Option<&str>,
        limit: usize,
    ) -> Result<Vec<ExchangeSummary>, String> {
        let conn = self.conn.lock();
        let mut stmt = conn
            .prepare(
                "SELECT id, ts, host, method, url, status, content_type, req_len, resp_len, duration_ms, rewritten
                 FROM exchanges ORDER BY ts DESC, rowid DESC LIMIT ?1",
            )
            .map_err(|e| format!("Query failed: {e}"))?;

        let rows = stmt
            .query_map([limit.clamp(1, 500) as i64], |r| {
                Ok(ExchangeSummary {
                    id: r.get(0)?,
                    ts: r.get(1)?,
                    host: r.get(2)?,
                    method: r.get(3)?,
                    url: r.get(4)?,
                    status: r.get::<_, i64>(5)? as u16,
                    content_type: r.get(6)?,
                    req_len: r.get::<_, i64>(7)? as usize,
                    resp_len: r.get::<_, i64>(8)? as usize,
                    duration_ms: r.get::<_, i64>(9)? as u64,
                    rewritten: r.get::<_, i64>(10)? != 0,
                })
            })
            .map_err(|e| format!("Map failed: {e}"))?;

        let host_f = host.unwrap_or("").trim().to_lowercase();
        let method_f = method.unwrap_or("").trim().to_uppercase();
        let q_f = q.unwrap_or("").trim().to_lowercase();

        Ok(rows
            .flatten()
            .filter(|e| {
                if !host_f.is_empty() && !e.host.to_lowercase().contains(&host_f) {
                    return false;
                }
                if !method_f.is_empty() && e.method.to_uppercase() != method_f {
                    return false;
                }
                if !q_f.is_empty()
                    && !e.url.to_lowercase().contains(&q_f)
                    && !e.host.to_lowercase().contains(&q_f)
                {
                    return false;
                }
                true
            })
            .collect())
    }

    pub fn get_exchange(&self, id: &str) -> Result<Option<ExchangeDetail>, String> {
        let conn = self.conn.lock();
        let summary: Option<ExchangeSummary> = conn
            .query_row(
                "SELECT id, ts, host, method, url, status, content_type, req_len, resp_len, duration_ms, rewritten
                 FROM exchanges WHERE id = ?1",
                [id],
                |r| {
                    Ok(ExchangeSummary {
                        id: r.get(0)?,
                        ts: r.get(1)?,
                        host: r.get(2)?,
                        method: r.get(3)?,
                        url: r.get(4)?,
                        status: r.get::<_, i64>(5)? as u16,
                        content_type: r.get(6)?,
                        req_len: r.get::<_, i64>(7)? as usize,
                        resp_len: r.get::<_, i64>(8)? as usize,
                        duration_ms: r.get::<_, i64>(9)? as u64,
                        rewritten: r.get::<_, i64>(10)? != 0,
                    })
                },
            )
            .ok();

        let Some(summary) = summary else {
            return Ok(None);
        };

        let detail = conn
            .query_row(
                "SELECT req_headers_json, req_body, resp_headers_json, resp_body, rewrites_json
                 FROM exchange_bodies WHERE id = ?1",
                [id],
                |r| {
                    let req_h: String = r.get(0)?;
                    let req_b: Vec<u8> = r.get(1)?;
                    let resp_h: String = r.get(2)?;
                    let resp_b: Vec<u8> = r.get(3)?;
                    let rw_raw: String = r.get(4)?;
                    Ok(ExchangeDetail {
                        summary: summary.clone(),
                        req_headers: serde_json::from_str(&req_h).unwrap_or_default(),
                        req_body: String::from_utf8_lossy(&req_b).to_string(),
                        resp_headers: serde_json::from_str(&resp_h).unwrap_or_default(),
                        resp_body: String::from_utf8_lossy(&resp_b).to_string(),
                        rewrites: serde_json::from_str(&rw_raw).unwrap_or_default(),
                    })
                },
            )
            .ok();

        Ok(detail)
    }

    pub fn clear_exchanges(&self) -> Result<(), String> {
        self.conn
            .lock()
            .execute_batch("DELETE FROM exchange_bodies; DELETE FROM exchanges;")
            .map_err(|e| format!("Failed to clear exchanges: {e}"))
    }

    /// Searches across both URLs and captured request/response bodies.
    pub fn search_bodies(&self, needle: &str, limit: usize) -> Result<Vec<ExchangeSummary>, String> {
        let q = needle.trim().to_lowercase();
        if q.is_empty() {
            return self.list_exchanges(None, None, None, limit);
        }
        let all = self.list_exchanges(None, None, None, 300)?;
        let mut matched = Vec::new();
        for item in all {
            if item.url.to_lowercase().contains(&q) || item.host.to_lowercase().contains(&q) {
                matched.push(item);
            } else if let Some(d) = self.get_exchange(&item.id)? {
                if d.req_body.to_lowercase().contains(&q) || d.resp_body.to_lowercase().contains(&q) {
                    matched.push(item);
                }
            }
            if matched.len() >= limit {
                break;
            }
        }
        Ok(matched)
    }

    pub fn export_har(&self, limit: usize) -> Result<Value, String> {
        let list = self.list_exchanges(None, None, None, limit)?;
        let mut entries = Vec::new();
        for item in list {
            if let Some(d) = self.get_exchange(&item.id)? {
                let req_headers: Vec<Value> = d
                    .req_headers
                    .iter()
                    .map(|(k, v)| json!({ "name": k, "value": v }))
                    .collect();
                let resp_headers: Vec<Value> = d
                    .resp_headers
                    .iter()
                    .map(|(k, v)| json!({ "name": k, "value": v }))
                    .collect();
                entries.push(json!({
                    "startedDateTime": chrono::DateTime::from_timestamp(d.summary.ts, 0)
                        .map(|dt| dt.to_rfc3339())
                        .unwrap_or_default(),
                    "time": d.summary.duration_ms,
                    "request": {
                        "method": d.summary.method,
                        "url": d.summary.url,
                        "httpVersion": "HTTP/1.1",
                        "headers": req_headers,
                        "queryString": [],
                        "headersSize": -1,
                        "bodySize": d.summary.req_len,
                        "postData": if d.req_body.is_empty() { Value::Null } else { json!({ "mimeType": "text/plain", "text": d.req_body }) }
                    },
                    "response": {
                        "status": d.summary.status,
                        "statusText": "",
                        "httpVersion": "HTTP/1.1",
                        "headers": resp_headers,
                        "content": {
                            "size": d.summary.resp_len,
                            "mimeType": d.summary.content_type,
                            "text": d.resp_body
                        },
                        "headersSize": -1,
                        "bodySize": d.summary.resp_len
                    }
                }));
            }
        }
        Ok(json!({
            "log": {
                "version": "1.2",
                "creator": { "name": "Beacon Capture Proxy", "version": "0.11.1" },
                "entries": entries
            }
        }))
    }

    pub fn list_rules(&self) -> Result<Vec<RewriteRule>, String> {
        let conn = self.conn.lock();
        let mut stmt = conn
            .prepare(
                "SELECT id, name, enabled, phase, priority, matchers_json, actions_json, note
                 FROM rewrite_rules ORDER BY priority ASC, id ASC",
            )
            .map_err(|e| format!("Rules query failed: {e}"))?;
        let rows = stmt
            .query_map([], |r| {
                let phase_s: String = r.get(3)?;
                let phase = if phase_s == "response" {
                    Phase::Response
                } else {
                    Phase::Request
                };
                let matchers_raw: String = r.get(5)?;
                let actions_raw: String = r.get(6)?;
                Ok(RewriteRule {
                    id: r.get(0)?,
                    name: r.get(1)?,
                    enabled: r.get::<_, i64>(2)? != 0,
                    phase,
                    priority: r.get(4)?,
                    matchers: serde_json::from_str::<Matchers>(&matchers_raw).unwrap_or_default(),
                    actions: serde_json::from_str::<Vec<Action>>(&actions_raw).unwrap_or_default(),
                    note: r.get(7)?,
                })
            })
            .map_err(|e| format!("Rules map failed: {e}"))?;
        Ok(rows.flatten().collect())
    }

    pub fn save_rule(&self, mut rule: RewriteRule) -> Result<RewriteRule, String> {
        let phase_s = match rule.phase {
            Phase::Request => "request",
            Phase::Response => "response",
        };
        let matchers_json = serde_json::to_string(&rule.matchers).unwrap_or_else(|_| "{}".into());
        let actions_json = serde_json::to_string(&rule.actions).unwrap_or_else(|_| "[]".into());
        let conn = self.conn.lock();
        if rule.id > 0 {
            conn.execute(
                "UPDATE rewrite_rules SET name = ?1, enabled = ?2, phase = ?3, priority = ?4, matchers_json = ?5, actions_json = ?6, note = ?7 WHERE id = ?8",
                params![
                    rule.name,
                    if rule.enabled { 1 } else { 0 },
                    phase_s,
                    rule.priority,
                    matchers_json,
                    actions_json,
                    rule.note,
                    rule.id
                ],
            )
            .map_err(|e| format!("Failed to update rule: {e}"))?;
        } else {
            conn.execute(
                "INSERT INTO rewrite_rules (name, enabled, phase, priority, matchers_json, actions_json, note)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                params![
                    rule.name,
                    if rule.enabled { 1 } else { 0 },
                    phase_s,
                    rule.priority,
                    matchers_json,
                    actions_json,
                    rule.note
                ],
            )
            .map_err(|e| format!("Failed to insert rule: {e}"))?;
            rule.id = conn.last_insert_rowid();
        }
        Ok(rule)
    }

    pub fn delete_rule(&self, id: i64) -> Result<(), String> {
        self.conn
            .lock()
            .execute("DELETE FROM rewrite_rules WHERE id = ?1", [id])
            .map_err(|e| format!("Failed to delete rule: {e}"))?;
        Ok(())
    }
}
