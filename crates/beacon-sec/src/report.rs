//! Security finding model + Markdown/CSV report rendering
//! (ported from Go `report/findings.go`).

use crate::evidence::EvidenceReceipt;
use chrono::Utc;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Finding {
    pub id: String,
    pub task_id: String,
    pub name: String,
    #[serde(default)]
    pub vuln_class: String,
    pub severity: String, // critical | high | medium | low | info
    pub status: String,   // open | confirmed | retested | false_positive | fixed
    #[serde(default)]
    pub summary: String,
    #[serde(default)]
    pub evidence: String,
    #[serde(default)]
    pub remediation: String,
    #[serde(default)]
    pub target_url: String,
    #[serde(default)]
    pub receipts: Vec<EvidenceReceipt>,
    pub created_at: String,
}

fn severity_rank(sev: &str) -> u8 {
    match sev.to_lowercase().as_str() {
        "critical" => 0,
        "high" => 1,
        "medium" => 2,
        "low" => 3,
        _ => 4,
    }
}

pub fn render_findings_markdown(findings: &[Finding]) -> String {
    let mut items = findings.to_vec();
    items.sort_by(|a, b| {
        severity_rank(&a.severity)
            .cmp(&severity_rank(&b.severity))
            .then_with(|| b.created_at.cmp(&a.created_at))
    });

    let mut counts: HashMap<String, usize> = HashMap::new();
    for f in &items {
        *counts.entry(f.severity.to_lowercase()).or_insert(0) += 1;
    }

    let mut out = String::new();
    out.push_str("# Beacon Security Findings Report\n\n");
    out.push_str(&format!(
        "- **Generated at**: {}\n",
        Utc::now().format("%Y-%m-%d %H:%M:%S UTC")
    ));
    out.push_str(&format!("- **Total findings**: {}\n\n", items.len()));

    out.push_str("## Summary\n\n| Severity | Count |\n| --- | --- |\n");
    for (key, label) in [
        ("critical", "Critical"),
        ("high", "High"),
        ("medium", "Medium"),
        ("low", "Low"),
        ("info", "Info"),
    ] {
        out.push_str(&format!(
            "| {label} | {} |\n",
            counts.get(key).copied().unwrap_or(0)
        ));
    }
    out.push('\n');

    if items.is_empty() {
        out.push_str("_No security findings recorded._\n");
        return out;
    }

    out.push_str("## Vulnerability Details\n\n");
    for (idx, f) in items.iter().enumerate() {
        let title = if f.name.trim().is_empty() {
            if f.vuln_class.trim().is_empty() {
                "Uncategorized"
            } else {
                &f.vuln_class
            }
        } else {
            &f.name
        };
        out.push_str(&format!(
            "### {}. [{}] {title}\n\n",
            idx + 1,
            f.severity.to_uppercase()
        ));
        if !f.vuln_class.is_empty() {
            out.push_str(&format!("- **Class**: {}\n", f.vuln_class));
        }
        out.push_str(&format!("- **Status**: {}\n", f.status));
        if !f.target_url.is_empty() {
            out.push_str(&format!("- **Target**: `{}`\n", f.target_url));
        }
        out.push_str(&format!("- **Found at**: {}\n\n", f.created_at));
        if !f.summary.trim().is_empty() {
            out.push_str(&format!("{}\n\n", f.summary.trim()));
        }
        if !f.evidence.trim().is_empty() {
            out.push_str(&format!("**Evidence:**\n\n```\n{}\n```\n\n", f.evidence.trim()));
        }
        if !f.receipts.is_empty() {
            out.push_str("**HTTP Receipts:**\n\n");
            for r in &f.receipts {
                out.push_str(&format!(
                    "- `{} {}` → HTTP `{}` (captured {})\n",
                    r.method, r.url, r.status_code, r.captured_at
                ));
            }
            out.push('\n');
        }
        if !f.remediation.trim().is_empty() {
            out.push_str(&format!("**Remediation:**\n\n{}\n\n", f.remediation.trim()));
        }
        out.push_str("---\n\n");
    }

    out
}

pub fn render_single_finding_markdown(f: &Finding) -> String {
    render_findings_markdown(&[f.clone()])
}

pub fn render_findings_csv(findings: &[Finding]) -> String {
    let mut out = String::from("id,severity,status,vuln_class,name,target_url,created_at\n");
    for f in findings {
        let esc = |s: &str| format!("\"{}\"", s.replace('"', "\"\""));
        out.push_str(&format!(
            "{},{},{},{},{},{},{}\n",
            esc(&f.id),
            esc(&f.severity),
            esc(&f.status),
            esc(&f.vuln_class),
            esc(&f.name),
            esc(&f.target_url),
            esc(&f.created_at),
        ));
    }
    out
}
