//! External recon & scanner output ingestion (ported from ARTEX `bbot_ingest` / `enrich`).
//! Supports Nuclei JSONL, Subfinder / domain lists, URL lists, and Nmap grepable output.

use crate::report::Finding;
use crate::store::SecStore;
use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use uuid::Uuid;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct IngestResult {
    pub format_detected: String,
    pub assets_added: usize,
    pub findings_added: usize,
}

pub fn ingest_recon_output(
    store: &SecStore,
    task_id: &str,
    format_hint: Option<&str>,
    content: &str,
) -> Result<IngestResult, String> {
    let trimmed = content.trim();
    if trimmed.is_empty() {
        return Err("Recon output content cannot be empty".into());
    }

    let mut assets_added = 0usize;
    let mut findings_added = 0usize;

    let hint = format_hint.unwrap_or("auto").trim().to_lowercase();
    let first_line = trimmed.lines().next().unwrap_or("").trim();

    let detected = if hint != "auto" && !hint.is_empty() {
        hint
    } else if first_line.starts_with('{') {
        "nuclei_jsonl".to_string()
    } else if trimmed.contains("Ports:") && trimmed.contains("Host:") {
        "nmap_grepable".to_string()
    } else if first_line.starts_with("http://") || first_line.starts_with("https://") {
        "urls".to_string()
    } else {
        "subdomains".to_string()
    };

    match detected.as_str() {
        "nuclei_jsonl" | "jsonl" => {
            for line in trimmed.lines() {
                let l = line.trim();
                if l.is_empty() || !l.starts_with('{') {
                    continue;
                }
                let Ok(v) = serde_json::from_str::<Value>(l) else {
                    continue;
                };
                let matched_at = v
                    .get("matched-at")
                    .or_else(|| v.get("matched_at"))
                    .or_else(|| v.get("url"))
                    .or_else(|| v.get("host"))
                    .and_then(|x| x.as_str())
                    .unwrap_or("")
                    .to_string();

                if !matched_at.is_empty() {
                    let kind = if matched_at.starts_with("http") { "endpoint" } else { "host" };
                    if store
                        .upsert_asset(task_id, kind, &matched_at, &matched_at, json!({ "source": "ingest" }))
                        .is_ok()
                    {
                        assets_added += 1;
                    }
                }

                // If Nuclei-style template/info exists, also record as a Finding
                if let Some(info) = v.get("info") {
                    let name = info
                        .get("name")
                        .and_then(|x| x.as_str())
                        .or_else(|| v.get("template-id").and_then(|x| x.as_str()))
                        .unwrap_or("Imported Scanner Finding")
                        .to_string();
                    let severity = info
                        .get("severity")
                        .and_then(|x| x.as_str())
                        .unwrap_or("info")
                        .to_lowercase();
                    let desc = info
                        .get("description")
                        .and_then(|x| x.as_str())
                        .unwrap_or("")
                        .to_string();
                    let template_id = v
                        .get("template-id")
                        .and_then(|x| x.as_str())
                        .unwrap_or("scanner")
                        .to_string();
                    let finding = Finding {
                        id: Uuid::new_v4().to_string(),
                        task_id: task_id.to_string(),
                        name,
                        vuln_class: template_id,
                        severity,
                        status: "open".to_string(),
                        summary: desc,
                        evidence: l.chars().take(600).collect(),
                        remediation: info
                            .get("remediation")
                            .and_then(|x| x.as_str())
                            .unwrap_or("")
                            .to_string(),
                        target_url: matched_at,
                        receipts: Vec::new(),
                        created_at: Utc::now().to_rfc3339(),
                    };
                    if store.insert_finding(&finding).is_ok() {
                        findings_added += 1;
                    }
                }
            }
        }
        "nmap_grepable" => {
            for line in trimmed.lines() {
                if !line.starts_with("Host:") {
                    continue;
                }
                let host = line
                    .split_whitespace()
                    .nth(1)
                    .unwrap_or("")
                    .trim()
                    .to_string();
                if host.is_empty() {
                    continue;
                }
                let ports_part = line.split("Ports:").nth(1).unwrap_or("").trim();
                let label = if ports_part.is_empty() {
                    host.clone()
                } else {
                    format!("{host} ({})", ports_part.chars().take(80).collect::<String>())
                };
                if store
                    .upsert_asset(
                        task_id,
                        "host",
                        &host,
                        &label,
                        json!({ "source": "nmap", "ports": ports_part }),
                    )
                    .is_ok()
                {
                    assets_added += 1;
                }
            }
        }
        "urls" => {
            for line in trimmed.lines() {
                let u = line.trim();
                if u.is_empty() || u.starts_with('#') {
                    continue;
                }
                if store
                    .upsert_asset(task_id, "endpoint", u, u, json!({ "source": "url_list" }))
                    .is_ok()
                {
                    assets_added += 1;
                }
            }
        }
        _ => {
            for line in trimmed.lines() {
                let host = line.trim().trim_start_matches("*.").to_string();
                if host.is_empty() || host.starts_with('#') || host.contains(' ') {
                    continue;
                }
                if store
                    .upsert_asset(task_id, "host", &host, &host, json!({ "source": "subdomains" }))
                    .is_ok()
                {
                    assets_added += 1;
                }
            }
        }
    }

    Ok(IngestResult {
        format_detected: detected,
        assets_added,
        findings_added,
    })
}
