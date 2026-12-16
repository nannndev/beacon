//! SQLite persistence (`security.db`) for Pentest Tasks, the Two Linked Graphs
//! (Asset Graph + Exploration Graph + Anchor Edges), and Findings + Receipts.

use crate::evidence::EvidenceReceipt;
use crate::guard::TargetScope;
use crate::report::Finding;
use chrono::Utc;
use parking_lot::Mutex;
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::fs;
use std::path::Path;
use uuid::Uuid;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SecurityTask {
    pub id: String,
    pub name: String,
    pub goal: String,
    pub target_url: String,
    pub status: String, // queued | running | completed | stopped | failed
    pub scope: TargetScope,
    #[serde(default)]
    pub summary: String,
    pub turns_used: i64,
    pub tokens_used: i64,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AssetNode {
    pub id: String,
    pub task_id: String,
    pub kind: String, // host | endpoint | parameter | auth | technology
    pub key: String,
    pub label: String,
    pub metadata: Value,
    pub discovered_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ExplorationNode {
    pub id: String,
    pub task_id: String,
    pub parent_id: Option<String>,
    pub intent: String,
    pub action: String,
    pub status: String, // pending | running | completed | blocked | failed
    pub outcome: String,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AnchorEdge {
    pub exploration_id: String,
    pub asset_id: String,
    pub relation: String, // discovered | tested | confirmed_on
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AuditLogRow {
    pub id: i64,
    pub task_id: String,
    pub ts: i64,
    pub tool: String,
    pub action: String,
    pub reason: String,
    pub target: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ApprovalRequest {
    pub id: String,
    pub task_id: String,
    pub tool: String,
    pub method: String,
    pub target_url: String,
    pub reason: String,
    pub status: String, // pending | approved | denied
    pub created_at: String,
    pub decided_at: Option<String>,
}

pub struct SecStore {
    conn: Mutex<Connection>,
}

impl SecStore {
    pub fn open<P: AsRef<Path>>(data_dir: P) -> Result<Self, String> {
        let dir = data_dir.as_ref();
        let _ = fs::create_dir_all(dir);
        let db_path = dir.join("security.db");
        let conn = Connection::open(&db_path)
            .map_err(|e| format!("Failed to open security.db: {e}"))?;
        let _ = conn.busy_timeout(std::time::Duration::from_secs(10));
        let store = Self {
            conn: Mutex::new(conn),
        };
        store.init_schema()?;
        Ok(store)
    }

    fn init_schema(&self) -> Result<(), String> {
        let conn = self.conn.lock();
        conn.execute_batch(
            "
            PRAGMA busy_timeout = 10000;
            PRAGMA journal_mode = WAL;
            CREATE TABLE IF NOT EXISTS sec_tasks (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                goal TEXT NOT NULL,
                target_url TEXT NOT NULL,
                status TEXT NOT NULL,
                scope_json TEXT NOT NULL,
                summary TEXT NOT NULL DEFAULT '',
                turns_used INTEGER NOT NULL DEFAULT 0,
                tokens_used INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS sec_assets (
                id TEXT PRIMARY KEY,
                task_id TEXT NOT NULL,
                kind TEXT NOT NULL,
                asset_key TEXT NOT NULL,
                label TEXT NOT NULL,
                metadata_json TEXT NOT NULL,
                discovered_at TEXT NOT NULL,
                UNIQUE(task_id, kind, asset_key)
            );
            CREATE TABLE IF NOT EXISTS sec_explorations (
                id TEXT PRIMARY KEY,
                task_id TEXT NOT NULL,
                parent_id TEXT,
                intent TEXT NOT NULL,
                action TEXT NOT NULL,
                status TEXT NOT NULL,
                outcome TEXT NOT NULL DEFAULT '',
                created_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS sec_anchors (
                exploration_id TEXT NOT NULL,
                asset_id TEXT NOT NULL,
                relation TEXT NOT NULL,
                PRIMARY KEY (exploration_id, asset_id, relation)
            );
            CREATE TABLE IF NOT EXISTS sec_findings (
                id TEXT PRIMARY KEY,
                task_id TEXT NOT NULL,
                name TEXT NOT NULL,
                vuln_class TEXT NOT NULL,
                severity TEXT NOT NULL,
                status TEXT NOT NULL,
                summary TEXT NOT NULL,
                evidence TEXT NOT NULL,
                remediation TEXT NOT NULL,
                target_url TEXT NOT NULL,
                receipts_json TEXT NOT NULL,
                created_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS sec_approvals (
                id TEXT PRIMARY KEY,
                task_id TEXT NOT NULL,
                tool TEXT NOT NULL,
                method TEXT NOT NULL,
                target_url TEXT NOT NULL,
                reason TEXT NOT NULL,
                status TEXT NOT NULL,
                created_at TEXT NOT NULL,
                decided_at TEXT
            );
            CREATE TABLE IF NOT EXISTS sec_audit_log (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                task_id TEXT NOT NULL,
                ts INTEGER NOT NULL,
                tool TEXT NOT NULL,
                action TEXT NOT NULL,
                reason TEXT NOT NULL DEFAULT '',
                target TEXT NOT NULL DEFAULT ''
            );
            CREATE INDEX IF NOT EXISTS idx_sec_audit_task ON sec_audit_log(task_id, id DESC);
            ",
        )
        .map_err(|e| format!("Failed to initialize security.db schema: {e}"))
    }

    pub fn create_task(
        &self,
        name: &str,
        goal: &str,
        target_url: &str,
        scope: TargetScope,
    ) -> Result<SecurityTask, String> {
        let now = Utc::now().to_rfc3339();
        let task = SecurityTask {
            id: Uuid::new_v4().to_string(),
            name: name.trim().to_string(),
            goal: goal.trim().to_string(),
            target_url: target_url.trim().to_string(),
            status: "queued".to_string(),
            scope,
            summary: String::new(),
            turns_used: 0,
            tokens_used: 0,
            created_at: now.clone(),
            updated_at: now,
        };
        let scope_json = serde_json::to_string(&task.scope).unwrap_or_else(|_| "{}".into());
        self.conn
            .lock()
            .execute(
                "INSERT INTO sec_tasks (id, name, goal, target_url, status, scope_json, summary, turns_used, tokens_used, created_at, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 0, 0, ?8, ?9)",
                params![
                    task.id,
                    task.name,
                    task.goal,
                    task.target_url,
                    task.status,
                    scope_json,
                    task.summary,
                    task.created_at,
                    task.updated_at
                ],
            )
            .map_err(|e| format!("Failed to insert task: {e}"))?;
        Ok(task)
    }

    pub fn update_task_status(
        &self,
        task_id: &str,
        status: &str,
        summary: Option<&str>,
        turns_used: i64,
        tokens_used: i64,
    ) -> Result<(), String> {
        let now = Utc::now().to_rfc3339();
        let conn = self.conn.lock();
        if let Some(s) = summary {
            conn.execute(
                "UPDATE sec_tasks SET status = ?1, summary = ?2, turns_used = ?3, tokens_used = ?4, updated_at = ?5 WHERE id = ?6",
                params![status, s, turns_used, tokens_used, now, task_id],
            )
        } else {
            conn.execute(
                "UPDATE sec_tasks SET status = ?1, turns_used = ?2, tokens_used = ?3, updated_at = ?4 WHERE id = ?5",
                params![status, turns_used, tokens_used, now, task_id],
            )
        }
        .map_err(|e| format!("Failed to update task: {e}"))?;
        Ok(())
    }

    pub fn list_tasks(&self) -> Result<Vec<SecurityTask>, String> {
        let conn = self.conn.lock();
        let mut stmt = conn
            .prepare(
                "SELECT id, name, goal, target_url, status, scope_json, summary, turns_used, tokens_used, created_at, updated_at
                 FROM sec_tasks ORDER BY created_at DESC",
            )
            .map_err(|e| format!("Query failed: {e}"))?;
        let rows = stmt
            .query_map([], |r| {
                let scope_raw: String = r.get(5)?;
                let scope: TargetScope = serde_json::from_str(&scope_raw).unwrap_or_default();
                Ok(SecurityTask {
                    id: r.get(0)?,
                    name: r.get(1)?,
                    goal: r.get(2)?,
                    target_url: r.get(3)?,
                    status: r.get(4)?,
                    scope,
                    summary: r.get(6)?,
                    turns_used: r.get(7)?,
                    tokens_used: r.get(8)?,
                    created_at: r.get(9)?,
                    updated_at: r.get(10)?,
                })
            })
            .map_err(|e| format!("Map failed: {e}"))?;
        Ok(rows.flatten().collect())
    }

    pub fn get_task(&self, task_id: &str) -> Result<Option<SecurityTask>, String> {
        Ok(self.list_tasks()?.into_iter().find(|t| t.id == task_id))
    }

    pub fn delete_task(&self, task_id: &str) -> Result<(), String> {
        let conn = self.conn.lock();
        let _ = conn.execute(
            "DELETE FROM sec_anchors WHERE exploration_id IN (SELECT id FROM sec_explorations WHERE task_id = ?1)",
            [task_id],
        );
        let _ = conn.execute("DELETE FROM sec_explorations WHERE task_id = ?1", [task_id]);
        let _ = conn.execute("DELETE FROM sec_assets WHERE task_id = ?1", [task_id]);
        let _ = conn.execute("DELETE FROM sec_findings WHERE task_id = ?1", [task_id]);
        let _ = conn.execute("DELETE FROM sec_approvals WHERE task_id = ?1", [task_id]);
        let _ = conn.execute("DELETE FROM sec_audit_log WHERE task_id = ?1", [task_id]);
        conn.execute("DELETE FROM sec_tasks WHERE id = ?1", [task_id])
            .map_err(|e| format!("Failed to delete task: {e}"))?;
        Ok(())
    }

    pub fn upsert_asset(
        &self,
        task_id: &str,
        kind: &str,
        key: &str,
        label: &str,
        metadata: Value,
    ) -> Result<AssetNode, String> {
        let now = Utc::now().to_rfc3339();
        let meta_json = serde_json::to_string(&metadata).unwrap_or_else(|_| "{}".into());
        let conn = self.conn.lock();
        let existing_id: Option<String> = conn
            .query_row(
                "SELECT id FROM sec_assets WHERE task_id = ?1 AND kind = ?2 AND asset_key = ?3",
                params![task_id, kind, key],
                |r| r.get(0),
            )
            .ok();

        let id = existing_id.unwrap_or_else(|| Uuid::new_v4().to_string());
        conn.execute(
            "INSERT INTO sec_assets (id, task_id, kind, asset_key, label, metadata_json, discovered_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
             ON CONFLICT(task_id, kind, asset_key) DO UPDATE SET label = excluded.label, metadata_json = excluded.metadata_json",
            params![id, task_id, kind, key, label, meta_json, now],
        )
        .map_err(|e| format!("Failed to upsert asset: {e}"))?;

        Ok(AssetNode {
            id,
            task_id: task_id.to_string(),
            kind: kind.to_string(),
            key: key.to_string(),
            label: label.to_string(),
            metadata,
            discovered_at: now,
        })
    }

    pub fn add_exploration(
        &self,
        task_id: &str,
        parent_id: Option<&str>,
        intent: &str,
        action: &str,
        status: &str,
        outcome: &str,
    ) -> Result<ExplorationNode, String> {
        let now = Utc::now().to_rfc3339();
        let node = ExplorationNode {
            id: Uuid::new_v4().to_string(),
            task_id: task_id.to_string(),
            parent_id: parent_id.map(str::to_string),
            intent: intent.to_string(),
            action: action.to_string(),
            status: status.to_string(),
            outcome: outcome.to_string(),
            created_at: now,
        };
        self.conn
            .lock()
            .execute(
                "INSERT INTO sec_explorations (id, task_id, parent_id, intent, action, status, outcome, created_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
                params![
                    node.id,
                    node.task_id,
                    node.parent_id,
                    node.intent,
                    node.action,
                    node.status,
                    node.outcome,
                    node.created_at
                ],
            )
            .map_err(|e| format!("Failed to insert exploration node: {e}"))?;
        Ok(node)
    }

    pub fn link_anchor(
        &self,
        exploration_id: &str,
        asset_id: &str,
        relation: &str,
    ) -> Result<(), String> {
        self.conn
            .lock()
            .execute(
                "INSERT OR IGNORE INTO sec_anchors (exploration_id, asset_id, relation) VALUES (?1, ?2, ?3)",
                params![exploration_id, asset_id, relation],
            )
            .map_err(|e| format!("Failed to link anchor: {e}"))?;
        Ok(())
    }

    pub fn task_graph(
        &self,
        task_id: &str,
    ) -> Result<(Vec<AssetNode>, Vec<ExplorationNode>, Vec<AnchorEdge>), String> {
        let conn = self.conn.lock();

        let mut a_stmt = conn
            .prepare("SELECT id, task_id, kind, asset_key, label, metadata_json, discovered_at FROM sec_assets WHERE task_id = ?1 ORDER BY discovered_at ASC")
            .map_err(|e| format!("Assets query failed: {e}"))?;
        let assets: Vec<AssetNode> = a_stmt
            .query_map([task_id], |r| {
                let meta_raw: String = r.get(5)?;
                let metadata = serde_json::from_str(&meta_raw).unwrap_or(Value::Null);
                Ok(AssetNode {
                    id: r.get(0)?,
                    task_id: r.get(1)?,
                    kind: r.get(2)?,
                    key: r.get(3)?,
                    label: r.get(4)?,
                    metadata,
                    discovered_at: r.get(6)?,
                })
            })
            .map_err(|e| format!("Assets map failed: {e}"))?
            .flatten()
            .collect();

        let mut e_stmt = conn
            .prepare("SELECT id, task_id, parent_id, intent, action, status, outcome, created_at FROM sec_explorations WHERE task_id = ?1 ORDER BY created_at ASC")
            .map_err(|e| format!("Explorations query failed: {e}"))?;
        let explorations: Vec<ExplorationNode> = e_stmt
            .query_map([task_id], |r| {
                Ok(ExplorationNode {
                    id: r.get(0)?,
                    task_id: r.get(1)?,
                    parent_id: r.get(2)?,
                    intent: r.get(3)?,
                    action: r.get(4)?,
                    status: r.get(5)?,
                    outcome: r.get(6)?,
                    created_at: r.get(7)?,
                })
            })
            .map_err(|e| format!("Explorations map failed: {e}"))?
            .flatten()
            .collect();

        let mut an_stmt = conn
            .prepare(
                "SELECT a.exploration_id, a.asset_id, a.relation
                 FROM sec_anchors a
                 INNER JOIN sec_explorations e ON e.id = a.exploration_id
                 WHERE e.task_id = ?1",
            )
            .map_err(|e| format!("Anchors query failed: {e}"))?;
        let anchors: Vec<AnchorEdge> = an_stmt
            .query_map([task_id], |r| {
                Ok(AnchorEdge {
                    exploration_id: r.get(0)?,
                    asset_id: r.get(1)?,
                    relation: r.get(2)?,
                })
            })
            .map_err(|e| format!("Anchors map failed: {e}"))?
            .flatten()
            .collect();

        Ok((assets, explorations, anchors))
    }

    pub fn insert_finding(&self, finding: &Finding) -> Result<(), String> {
        let receipts_json =
            serde_json::to_string(&finding.receipts).unwrap_or_else(|_| "[]".into());
        self.conn
            .lock()
            .execute(
                "INSERT INTO sec_findings (id, task_id, name, vuln_class, severity, status, summary, evidence, remediation, target_url, receipts_json, created_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
                params![
                    finding.id,
                    finding.task_id,
                    finding.name,
                    finding.vuln_class,
                    finding.severity,
                    finding.status,
                    finding.summary,
                    finding.evidence,
                    finding.remediation,
                    finding.target_url,
                    receipts_json,
                    finding.created_at
                ],
            )
            .map_err(|e| format!("Failed to insert finding: {e}"))?;
        Ok(())
    }

    pub fn list_findings(&self, task_id: Option<&str>) -> Result<Vec<Finding>, String> {
        let conn = self.conn.lock();
        let sql = if task_id.is_some() {
            "SELECT id, task_id, name, vuln_class, severity, status, summary, evidence, remediation, target_url, receipts_json, created_at
             FROM sec_findings WHERE task_id = ?1 ORDER BY created_at DESC"
        } else {
            "SELECT id, task_id, name, vuln_class, severity, status, summary, evidence, remediation, target_url, receipts_json, created_at
             FROM sec_findings ORDER BY created_at DESC"
        };
        let mut stmt = conn
            .prepare(sql)
            .map_err(|e| format!("Findings query failed: {e}"))?;

        let map_row = |r: &rusqlite::Row| -> rusqlite::Result<Finding> {
            let receipts_raw: String = r.get(10)?;
            let receipts: Vec<EvidenceReceipt> =
                serde_json::from_str(&receipts_raw).unwrap_or_default();
            Ok(Finding {
                id: r.get(0)?,
                task_id: r.get(1)?,
                name: r.get(2)?,
                vuln_class: r.get(3)?,
                severity: r.get(4)?,
                status: r.get(5)?,
                summary: r.get(6)?,
                evidence: r.get(7)?,
                remediation: r.get(8)?,
                target_url: r.get(9)?,
                receipts,
                created_at: r.get(11)?,
            })
        };

        let items: Vec<Finding> = if let Some(tid) = task_id {
            stmt.query_map([tid], map_row)
                .map_err(|e| format!("Findings map failed: {e}"))?
                .flatten()
                .collect()
        } else {
            stmt.query_map([], map_row)
                .map_err(|e| format!("Findings map failed: {e}"))?
                .flatten()
                .collect()
        };
        Ok(items)
    }

    pub fn update_finding_status(&self, finding_id: &str, status: &str) -> Result<(), String> {
        self.conn
            .lock()
            .execute(
                "UPDATE sec_findings SET status = ?1 WHERE id = ?2",
                params![status, finding_id],
            )
            .map_err(|e| format!("Failed to update finding status: {e}"))?;
        Ok(())
    }

    pub fn create_approval(
        &self,
        task_id: &str,
        tool: &str,
        method: &str,
        target_url: &str,
        reason: &str,
    ) -> Result<ApprovalRequest, String> {
        let now = Utc::now().to_rfc3339();
        let req = ApprovalRequest {
            id: Uuid::new_v4().to_string(),
            task_id: task_id.to_string(),
            tool: tool.to_string(),
            method: method.to_uppercase(),
            target_url: target_url.to_string(),
            reason: reason.to_string(),
            status: "pending".to_string(),
            created_at: now,
            decided_at: None,
        };
        self.conn
            .lock()
            .execute(
                "INSERT INTO sec_approvals (id, task_id, tool, method, target_url, reason, status, created_at, decided_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, NULL)",
                params![
                    req.id,
                    req.task_id,
                    req.tool,
                    req.method,
                    req.target_url,
                    req.reason,
                    req.status,
                    req.created_at
                ],
            )
            .map_err(|e| format!("Failed to insert approval: {e}"))?;
        Ok(req)
    }

    pub fn list_approvals(
        &self,
        task_id: Option<&str>,
        status: Option<&str>,
    ) -> Result<Vec<ApprovalRequest>, String> {
        let conn = self.conn.lock();
        let mut stmt = conn
            .prepare(
                "SELECT id, task_id, tool, method, target_url, reason, status, created_at, decided_at
                 FROM sec_approvals ORDER BY created_at DESC",
            )
            .map_err(|e| format!("Approvals query failed: {e}"))?;
        let rows = stmt
            .query_map([], |r| {
                Ok(ApprovalRequest {
                    id: r.get(0)?,
                    task_id: r.get(1)?,
                    tool: r.get(2)?,
                    method: r.get(3)?,
                    target_url: r.get(4)?,
                    reason: r.get(5)?,
                    status: r.get(6)?,
                    created_at: r.get(7)?,
                    decided_at: r.get(8)?,
                })
            })
            .map_err(|e| format!("Approvals map failed: {e}"))?;
        Ok(rows
            .flatten()
            .filter(|a| {
                if let Some(tid) = task_id {
                    if a.task_id != tid {
                        return false;
                    }
                }
                if let Some(st) = status {
                    if a.status != st {
                        return false;
                    }
                }
                true
            })
            .collect())
    }

    pub fn get_approval(&self, id: &str) -> Result<Option<ApprovalRequest>, String> {
        Ok(self.list_approvals(None, None)?.into_iter().find(|a| a.id == id))
    }

    pub fn decide_approval(&self, id: &str, decision: &str) -> Result<(), String> {
        let norm = if decision == "approved" {
            "approved"
        } else {
            "denied"
        };
        let now = Utc::now().to_rfc3339();
        self.conn
            .lock()
            .execute(
                "UPDATE sec_approvals SET status = ?1, decided_at = ?2 WHERE id = ?3",
                params![norm, now, id],
            )
            .map_err(|e| format!("Failed to update approval: {e}"))?;
        Ok(())
    }

    pub fn record_audit(
        &self,
        task_id: &str,
        tool: &str,
        action: &str,
        reason: &str,
        target: &str,
    ) -> Result<(), String> {
        let ts = Utc::now().timestamp();
        self.conn
            .lock()
            .execute(
                "INSERT INTO sec_audit_log (task_id, ts, tool, action, reason, target) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                params![task_id, ts, tool, action, reason, target],
            )
            .map_err(|e| format!("Failed to insert audit log: {e}"))?;
        Ok(())
    }

    pub fn list_audit_log(&self, task_id: &str) -> Result<Vec<AuditLogRow>, String> {
        let conn = self.conn.lock();
        let mut stmt = conn
            .prepare(
                "SELECT id, task_id, ts, tool, action, reason, target
                 FROM sec_audit_log WHERE task_id = ?1 ORDER BY id DESC LIMIT 200",
            )
            .map_err(|e| format!("Audit query failed: {e}"))?;
        let rows = stmt
            .query_map([task_id], |r| {
                Ok(AuditLogRow {
                    id: r.get(0)?,
                    task_id: r.get(1)?,
                    ts: r.get(2)?,
                    tool: r.get(3)?,
                    action: r.get(4)?,
                    reason: r.get(5)?,
                    target: r.get(6)?,
                })
            })
            .map_err(|e| format!("Audit map failed: {e}"))?;
        Ok(rows.flatten().collect())
    }
}
