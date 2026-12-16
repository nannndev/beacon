//! Safety boundary layer: scope rules, built-in deny patterns, audit log,
//! and failure attribution (ported from Go `guard/guard.go`).

use chrono::Utc;
use parking_lot::Mutex;
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use url::Url;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum GuardAction {
    Allow,
    Block,
    Confirm,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AuditEntry {
    pub ts: i64,
    pub tool: String,
    pub action: GuardAction,
    #[serde(default)]
    pub reason: String,
    #[serde(default)]
    pub target: String,
    #[serde(default)]
    pub command: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TargetScope {
    /// Allowed hostnames or URL prefixes (empty = allow explicit target host only).
    #[serde(default)]
    pub allowed_hosts: Vec<String>,
    /// Explicitly denied hostnames or substrings.
    #[serde(default)]
    pub denied_hosts: Vec<String>,
    /// Block loopback/RFC1918 private IPs unless explicitly allowed.
    #[serde(default)]
    pub block_private_ips: bool,
    /// Require confirmation for mutating/destructive methods (POST/PUT/PATCH/DELETE).
    #[serde(default)]
    pub confirm_mutations: bool,
}

impl Default for TargetScope {
    fn default() -> Self {
        Self {
            allowed_hosts: Vec::new(),
            denied_hosts: vec![
                "169.254.169.254".to_string(), // cloud metadata
                "metadata.google.internal".to_string(),
            ],
            block_private_ips: false,
            confirm_mutations: false,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GuardDecision {
    pub action: GuardAction,
    pub reason: String,
}

pub struct SecurityGuard {
    scope: Mutex<TargetScope>,
    audit: Mutex<Vec<AuditEntry>>,
    attrib: Mutex<HashMap<String, usize>>,
}

impl SecurityGuard {
    pub fn new(scope: TargetScope) -> Self {
        Self {
            scope: Mutex::new(scope),
            audit: Mutex::new(Vec::new()),
            attrib: Mutex::new(HashMap::new()),
        }
    }

    pub fn set_scope(&self, scope: TargetScope) {
        *self.scope.lock() = scope;
    }

    pub fn scope(&self) -> TargetScope {
        self.scope.lock().clone()
    }

    /// Evaluates whether an HTTP target URL & method is permitted by scope rules.
    pub fn evaluate_http(&self, tool: &str, method: &str, raw_url: &str) -> GuardDecision {
        let scope = self.scope.lock().clone();
        let parsed = match Url::parse(raw_url) {
            Ok(u) => u,
            Err(e) => {
                let reason = format!("Invalid target URL: {e}");
                self.record(tool, GuardAction::Block, &reason, raw_url, "");
                return GuardDecision {
                    action: GuardAction::Block,
                    reason,
                };
            }
        };

        let host = parsed.host_str().unwrap_or("").to_lowercase();
        if host.is_empty() {
            let reason = "Target URL missing host".to_string();
            self.record(tool, GuardAction::Block, &reason, raw_url, "");
            return GuardDecision {
                action: GuardAction::Block,
                reason,
            };
        }

        if scope
            .denied_hosts
            .iter()
            .any(|d| !d.trim().is_empty() && host.contains(&d.to_lowercase()))
        {
            let reason = format!("Target host '{host}' is in deny list");
            self.record(tool, GuardAction::Block, &reason, raw_url, "");
            return GuardDecision {
                action: GuardAction::Block,
                reason,
            };
        }

        if scope.block_private_ips && is_private_or_loopback(&host) {
            let reason = format!("Private/loopback host '{host}' blocked by scope policy");
            self.record(tool, GuardAction::Block, &reason, raw_url, "");
            return GuardDecision {
                action: GuardAction::Block,
                reason,
            };
        }

        if !scope.allowed_hosts.is_empty()
            && !scope
                .allowed_hosts
                .iter()
                .any(|a| host_matches(&host, raw_url, a))
        {
            let reason = format!("Target '{host}' is outside allowed scope");
            self.record(tool, GuardAction::Block, &reason, raw_url, "");
            return GuardDecision {
                action: GuardAction::Block,
                reason,
            };
        }

        let upper_method = method.to_uppercase();
        if scope.confirm_mutations
            && matches!(upper_method.as_str(), "POST" | "PUT" | "PATCH" | "DELETE")
        {
            let reason = format!("Mutating HTTP {upper_method} requires approval");
            self.record(tool, GuardAction::Confirm, &reason, raw_url, "");
            return GuardDecision {
                action: GuardAction::Confirm,
                reason,
            };
        }

        self.record(tool, GuardAction::Allow, "", raw_url, "");
        GuardDecision {
            action: GuardAction::Allow,
            reason: String::new(),
        }
    }

    /// Evaluates shell/command strings against destructive or exfiltration patterns.
    pub fn evaluate_command(&self, tool: &str, command: &str) -> GuardDecision {
        let deny_patterns = [
            r"(?i)\brm\s+-rf\s+/",
            r"(?i)\bmkfs\b",
            r"(?i)\bshutdown\b|\breboot\b",
            r"(?i)\bcurl\b.*\|\s*(?:bash|sh)\b",
            r"(?i)\bwget\b.*\|\s*(?:bash|sh)\b",
            r"(?i)/etc/shadow",
        ];
        for pat in deny_patterns {
            if let Ok(re) = Regex::new(pat) {
                if re.is_match(command) {
                    let reason = format!("Blocked dangerous command matching policy ({pat})");
                    self.record(tool, GuardAction::Block, &reason, "", command);
                    return GuardDecision {
                        action: GuardAction::Block,
                        reason,
                    };
                }
            }
        }
        self.record(tool, GuardAction::Allow, "", "", command);
        GuardDecision {
            action: GuardAction::Allow,
            reason: String::new(),
        }
    }

    pub fn record_failure(&self, category: &str) {
        let mut map = self.attrib.lock();
        *map.entry(category.to_string()).or_insert(0) += 1;
    }

    pub fn failure_attribution(&self) -> HashMap<String, usize> {
        self.attrib.lock().clone()
    }

    pub fn audit_log(&self) -> Vec<AuditEntry> {
        self.audit.lock().clone()
    }

    fn record(&self, tool: &str, action: GuardAction, reason: &str, target: &str, command: &str) {
        let mut log = self.audit.lock();
        if log.len() >= 1000 {
            log.remove(0);
        }
        log.push(AuditEntry {
            ts: Utc::now().timestamp(),
            tool: tool.to_string(),
            action,
            reason: reason.to_string(),
            target: target.to_string(),
            command: command.to_string(),
        });
    }
}

/// Wraps untrusted HTTP response snippets so prompt-injection attempts inside
/// target responses are clearly fenced from system instructions.
pub fn fence_untrusted_output(source: &str, content: &str, max_chars: usize) -> String {
    let clipped: String = content.chars().take(max_chars).collect();
    format!(
        "<untrusted_http_evidence source=\"{source}\">\n{clipped}\n</untrusted_http_evidence>"
    )
}

fn host_matches(host: &str, full_url: &str, rule: &str) -> bool {
    let r = rule.trim().to_lowercase();
    if r.is_empty() {
        return false;
    }
    if r.contains("://") {
        return full_url.to_lowercase().starts_with(&r);
    }
    if let Some(suffix) = r.strip_prefix("*.") {
        return host == suffix || host.ends_with(&format!(".{suffix}"));
    }
    host == r
}

fn is_private_or_loopback(host: &str) -> bool {
    if host == "localhost" || host.ends_with(".local") {
        return true;
    }
    if let Ok(ip) = host.parse::<std::net::IpAddr>() {
        return match ip {
            std::net::IpAddr::V4(v4) => {
                v4.is_loopback() || v4.is_private() || v4.is_link_local()
            }
            std::net::IpAddr::V6(v6) => v6.is_loopback(),
        };
    }
    false
}
