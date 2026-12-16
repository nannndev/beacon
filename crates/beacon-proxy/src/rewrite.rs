//! HTTP Request/Response rewrite rules engine (ported from Go `traffic/rewrite`).
//! Rules fail open: a rule that errors leaves the message unchanged.

use regex::Regex;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use url::Url;

pub const MAX_BODY_SIZE: usize = 1 << 20; // 1 MiB
pub const MAX_PATTERN_SIZE: usize = 1 << 10; // 1 KiB

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Phase {
    Request,
    Response,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct HeaderMatcher {
    pub name: String,
    #[serde(default)]
    pub value_regex: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct Matchers {
    #[serde(default)]
    pub methods: Vec<String>,
    #[serde(default)]
    pub host: String,
    #[serde(default)]
    pub url_regex: String,
    #[serde(default)]
    pub headers: Vec<HeaderMatcher>,
    #[serde(default)]
    pub body_regex: String,
    #[serde(default)]
    pub status: Vec<String>,
    #[serde(default)]
    pub resp_headers: Vec<HeaderMatcher>,
    #[serde(default)]
    pub resp_body_regex: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Action {
    #[serde(rename = "type")]
    pub action_type: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub regex: String,
    #[serde(default)]
    pub value: String,
    #[serde(default)]
    pub sensitive: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RewriteRule {
    pub id: i64,
    pub name: String,
    pub enabled: bool,
    pub phase: Phase,
    #[serde(default)]
    pub priority: i32,
    #[serde(default)]
    pub matchers: Matchers,
    #[serde(default)]
    pub actions: Vec<Action>,
    #[serde(default)]
    pub note: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RewriteTrace {
    pub rule_id: i64,
    pub rule_name: String,
    pub phase: Phase,
    pub applied: bool,
    pub actions_run: Vec<String>,
}

#[derive(Debug, Clone)]
pub struct MutableRequest {
    pub method: String,
    pub url: String,
    pub headers: HashMap<String, String>,
    pub body: Vec<u8>,
}

#[derive(Debug, Clone)]
pub struct MutableResponse {
    pub status: u16,
    pub headers: HashMap<String, String>,
    pub body: Vec<u8>,
}

pub fn validate_rule(rule: &RewriteRule) -> Result<(), String> {
    if rule.name.trim().is_empty() {
        return Err("Rule name is required".into());
    }
    if rule.actions.is_empty() {
        return Err("Rule must have at least one action".into());
    }
    for pat in [&rule.matchers.url_regex, &rule.matchers.body_regex, &rule.matchers.resp_body_regex] {
        if !pat.is_empty() {
            if pat.len() > MAX_PATTERN_SIZE {
                return Err("Matcher regex exceeds max length".into());
            }
            Regex::new(pat).map_err(|e| format!("Invalid matcher regex: {e}"))?;
        }
    }
    for hm in rule.matchers.headers.iter().chain(rule.matchers.resp_headers.iter()) {
        if hm.name.trim().is_empty() {
            return Err("Header matcher name is required".into());
        }
        if !hm.value_regex.is_empty() {
            Regex::new(&hm.value_regex).map_err(|e| format!("Invalid header value regex: {e}"))?;
        }
    }
    for act in &rule.actions {
        if matches!(act.action_type.as_str(), "replace_url" | "replace_header" | "replace_body") {
            if act.regex.is_empty() {
                return Err(format!("Action '{}' requires regex", act.action_type));
            }
            Regex::new(&act.regex).map_err(|e| format!("Invalid action regex: {e}"))?;
        }
        if matches!(
            act.action_type.as_str(),
            "delete_header" | "set_header" | "replace_header"
        ) && act.name.trim().is_empty()
        {
            return Err(format!("Action '{}' requires header name", act.action_type));
        }
        if act.action_type == "set_status" {
            let code: u16 = act
                .value
                .trim()
                .parse()
                .map_err(|_| "set_status value must be a valid HTTP status code".to_string())?;
            if !(100..=599).contains(&code) {
                return Err("set_status must be between 100 and 599".into());
            }
        }
    }
    Ok(())
}

pub fn apply_request_rules(rules: &[RewriteRule], req: &mut MutableRequest) -> Vec<RewriteTrace> {
    let mut sorted: Vec<&RewriteRule> = rules
        .iter()
        .filter(|r| r.enabled && r.phase == Phase::Request)
        .collect();
    sorted.sort_by_key(|r| (r.priority, r.id));

    let mut traces = Vec::new();
    for rule in sorted {
        if !matches_request(&rule.matchers, req) {
            continue;
        }
        let mut actions_run = Vec::new();
        for act in &rule.actions {
            if run_request_action(act, req) {
                actions_run.push(act.action_type.clone());
            }
        }
        traces.push(RewriteTrace {
            rule_id: rule.id,
            rule_name: rule.name.clone(),
            phase: Phase::Request,
            applied: !actions_run.is_empty(),
            actions_run,
        });
    }
    traces
}

pub fn apply_response_rules(
    rules: &[RewriteRule],
    req: &MutableRequest,
    resp: &mut MutableResponse,
) -> Vec<RewriteTrace> {
    let mut sorted: Vec<&RewriteRule> = rules
        .iter()
        .filter(|r| r.enabled && r.phase == Phase::Response)
        .collect();
    sorted.sort_by_key(|r| (r.priority, r.id));

    let mut traces = Vec::new();
    for rule in sorted {
        if !matches_request(&rule.matchers, req) || !matches_response(&rule.matchers, resp) {
            continue;
        }
        let mut actions_run = Vec::new();
        for act in &rule.actions {
            if run_response_action(act, resp) {
                actions_run.push(act.action_type.clone());
            }
        }
        traces.push(RewriteTrace {
            rule_id: rule.id,
            rule_name: rule.name.clone(),
            phase: Phase::Response,
            applied: !actions_run.is_empty(),
            actions_run,
        });
    }
    traces
}

fn matches_request(m: &Matchers, req: &MutableRequest) -> bool {
    if !m.methods.is_empty()
        && !m
            .methods
            .iter()
            .any(|x| x.eq_ignore_ascii_case(&req.method))
    {
        return false;
    }
    if !m.host.trim().is_empty() {
        let host = Url::parse(&req.url)
            .ok()
            .and_then(|u| u.host_str().map(str::to_lowercase))
            .unwrap_or_default();
        if !host_matches(&host, &m.host) {
            return false;
        }
    }
    if !m.url_regex.is_empty() {
        let Ok(re) = Regex::new(&m.url_regex) else {
            return false;
        };
        if !re.is_match(&req.url) {
            return false;
        }
    }
    if !headers_match(&m.headers, &req.headers) {
        return false;
    }
    if !m.body_regex.is_empty() {
        if req.body.len() > MAX_BODY_SIZE {
            return false;
        }
        let Ok(re) = Regex::new(&m.body_regex) else {
            return false;
        };
        let body_str = String::from_utf8_lossy(&req.body);
        if !re.is_match(&body_str) {
            return false;
        }
    }
    true
}

fn matches_response(m: &Matchers, resp: &MutableResponse) -> bool {
    if !m.status.is_empty() && !m.status.iter().any(|s| status_matches(resp.status, s)) {
        return false;
    }
    if !headers_match(&m.resp_headers, &resp.headers) {
        return false;
    }
    if !m.resp_body_regex.is_empty() {
        if resp.body.len() > MAX_BODY_SIZE {
            return false;
        }
        let Ok(re) = Regex::new(&m.resp_body_regex) else {
            return false;
        };
        let body_str = String::from_utf8_lossy(&resp.body);
        if !re.is_match(&body_str) {
            return false;
        }
    }
    true
}

fn host_matches(host: &str, rule: &str) -> bool {
    let r = rule.trim().to_lowercase();
    if let Some(suffix) = r.strip_prefix("*.") {
        host == suffix || host.ends_with(&format!(".{suffix}"))
    } else {
        host == r
    }
}

fn status_matches(status: u16, pat: &str) -> bool {
    let p = pat.trim().to_lowercase();
    if p.len() == 3 && p.ends_with("xx") {
        if let Some(first) = p.chars().next().and_then(|c| c.to_digit(10)) {
            return (status / 100) as u32 == first;
        }
    }
    p.parse::<u16>().map(|c| c == status).unwrap_or(false)
}

fn headers_match(matchers: &[HeaderMatcher], headers: &HashMap<String, String>) -> bool {
    for hm in matchers {
        let key = hm.name.trim().to_lowercase();
        let found = headers
            .iter()
            .find(|(k, _)| k.to_lowercase() == key)
            .map(|(_, v)| v.as_str());
        let Some(val) = found else {
            return false;
        };
        if !hm.value_regex.is_empty() {
            let Ok(re) = Regex::new(&hm.value_regex) else {
                return false;
            };
            if !re.is_match(val) {
                return false;
            }
        }
    }
    true
}

fn run_request_action(act: &Action, req: &mut MutableRequest) -> bool {
    match act.action_type.as_str() {
        "set_method" => {
            if act.value.trim().is_empty() {
                return false;
            }
            req.method = act.value.trim().to_uppercase();
            true
        }
        "set_path_query" => {
            if let Ok(mut parsed) = Url::parse(&req.url) {
                let pq = act.value.trim();
                let (p, q) = pq.split_once('?').unwrap_or((pq, ""));
                parsed.set_path(p);
                parsed.set_query(if q.is_empty() { None } else { Some(q) });
                req.url = parsed.to_string();
                return true;
            }
            false
        }
        "replace_url" => {
            if let Ok(re) = Regex::new(&act.regex) {
                req.url = re.replace_all(&req.url, act.value.as_str()).to_string();
                return true;
            }
            false
        }
        "delete_header" | "set_header" | "replace_header" => {
            apply_header_action(act, &mut req.headers)
        }
        "set_body" | "replace_body" => apply_body_action(act, &mut req.body),
        _ => false,
    }
}

fn run_response_action(act: &Action, resp: &mut MutableResponse) -> bool {
    match act.action_type.as_str() {
        "delete_header" | "set_header" | "replace_header" => {
            apply_header_action(act, &mut resp.headers)
        }
        "set_body" | "replace_body" => apply_body_action(act, &mut resp.body),
        "set_status" => {
            if let Ok(code) = act.value.trim().parse::<u16>() {
                resp.status = code;
                return true;
            }
            false
        }
        _ => false,
    }
}

fn apply_header_action(act: &Action, headers: &mut HashMap<String, String>) -> bool {
    let target = act.name.trim().to_lowercase();
    match act.action_type.as_str() {
        "delete_header" => {
            let keys: Vec<String> = headers
                .keys()
                .filter(|k| k.to_lowercase() == target)
                .cloned()
                .collect();
            let removed = !keys.is_empty();
            for k in keys {
                headers.remove(&k);
            }
            removed
        }
        "set_header" => {
            let keys: Vec<String> = headers
                .keys()
                .filter(|k| k.to_lowercase() == target)
                .cloned()
                .collect();
            for k in keys {
                headers.remove(&k);
            }
            headers.insert(act.name.trim().to_string(), act.value.clone());
            true
        }
        "replace_header" => {
            let Ok(re) = Regex::new(&act.regex) else {
                return false;
            };
            let mut changed = false;
            for (k, v) in headers.iter_mut() {
                if k.to_lowercase() == target {
                    *v = re.replace_all(v, act.value.as_str()).to_string();
                    changed = true;
                }
            }
            changed
        }
        _ => false,
    }
}

fn apply_body_action(act: &Action, body: &mut Vec<u8>) -> bool {
    if body.len() > MAX_BODY_SIZE {
        return false;
    }
    match act.action_type.as_str() {
        "set_body" => {
            *body = act.value.as_bytes().to_vec();
            true
        }
        "replace_body" => {
            let Ok(re) = Regex::new(&act.regex) else {
                return false;
            };
            let text = String::from_utf8_lossy(body);
            let replaced = re.replace_all(&text, act.value.as_str()).to_string();
            *body = replaced.into_bytes();
            true
        }
        _ => false,
    }
}
