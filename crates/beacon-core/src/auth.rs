//! Structured auth: project → folder → endpoint. Static types become headers.
//! OAuth 2.0 is resolved here into either a cached token or a token request;
//! `oauth::fetch_token` performs the HTTP call.

use parking_lot::Mutex;
use serde_json::Value;
use std::collections::HashMap;
use std::sync::LazyLock;
use std::time::{SystemTime, UNIX_EPOCH};

use base64::Engine;

const INHERIT: &str = "inherit";
const NONE: &str = "none";

fn now_unix() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs() as i64).unwrap_or(0)
}

struct CachedToken {
    access: String,
    refresh: String,
    /// Unix seconds. Zero means "until the process exits".
    exp: i64,
}

static CACHE: LazyLock<Mutex<HashMap<String, CachedToken>>> = LazyLock::new(|| Mutex::new(HashMap::new()));

pub fn remember_token(key: &str, access: &str, refresh: &str, expires_in: Option<u64>) {
    if key.is_empty() || access.is_empty() {
        return;
    }
    let exp = expires_in.map(|s| now_unix() + s as i64 - 30).unwrap_or(0);
    CACHE.lock().insert(
        key.to_string(),
        CachedToken { access: access.to_string(), refresh: refresh.to_string(), exp },
    );
}

fn cached(key: &str) -> Option<(String, String)> {
    let guard = CACHE.lock();
    let entry = guard.get(key)?;
    if entry.exp > 0 && entry.exp <= now_unix() {
        return None;
    }
    Some((entry.access.clone(), entry.refresh.clone()))
}

fn normalize_auth(auth: &Value) -> Option<HashMap<String, Value>> {
    let obj = auth.as_object()?;
    let kind = obj.get("type").and_then(|v| v.as_str()).unwrap_or("").trim().to_lowercase();
    if !["inherit", "none", "bearer", "basic", "apikey", "custom", "oauth2"].contains(&kind.as_str()) {
        return None;
    }
    let mut map: HashMap<String, Value> = obj.iter().map(|(k, v)| (k.clone(), v.clone())).collect();
    map.insert("type".to_string(), Value::String(kind));
    Some(map)
}

/// Outermost first. The most specific concrete spec wins; `inherit` defers; `none` clears.
pub fn effective_auth(chain: &[Value]) -> Option<HashMap<String, Value>> {
    let mut resolved = None;
    for level in chain {
        let Some(normalized) = normalize_auth(level) else { continue };
        if normalized.get("type").and_then(|v| v.as_str()) == Some(INHERIT) {
            continue;
        }
        resolved = Some(normalized);
    }
    resolved
}

fn text_of(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Null => String::new(),
        other => other.to_string(),
    }
}

fn value_of<F>(auth: &HashMap<String, Value>, keys: &[&str], resolve: &F) -> String
where
    F: Fn(&str) -> String,
{
    for key in keys {
        if let Some(v) = auth.get(*key) {
            let s = text_of(v);
            if !s.is_empty() {
                return resolve(&s);
            }
        }
    }
    String::new()
}

/// Headers for a concrete spec. OAuth 2.0 returns nothing here; the caller sets
/// `Authorization` after a token is available.
pub fn resolve_auth_headers<F>(auth: Option<&HashMap<String, Value>>, resolve: F) -> HashMap<String, String>
where
    F: Fn(&str) -> String,
{
    let Some(normalized) = auth else { return HashMap::new() };
    let kind = normalized.get("type").and_then(|v| v.as_str()).unwrap_or("");
    if kind == NONE || kind == INHERIT || kind == "oauth2" {
        return HashMap::new();
    }
    match kind {
        "bearer" => {
            let token = value_of(normalized, &["token", "value"], &resolve);
            if token.is_empty() {
                HashMap::new()
            } else {
                HashMap::from([("Authorization".into(), format!("Bearer {token}"))])
            }
        }
        "basic" => {
            let username = value_of(normalized, &["username", "user"], &resolve);
            let password = value_of(normalized, &["password", "pass"], &resolve);
            if username.is_empty() && password.is_empty() {
                HashMap::new()
            } else {
                let encoded = base64::engine::general_purpose::STANDARD.encode(format!("{username}:{password}"));
                HashMap::from([("Authorization".into(), format!("Basic {encoded}"))])
            }
        }
        "apikey" => {
            let header_name = value_of(normalized, &["key", "header"], &resolve);
            let header_name = if header_name.is_empty() { "X-API-Key".into() } else { header_name };
            let api_value = value_of(normalized, &["value", "token"], &resolve);
            let placement = normalized.get("in").and_then(|v| v.as_str()).unwrap_or("header").to_lowercase();
            if placement != "header" {
                HashMap::new()
            } else {
                HashMap::from([(header_name, api_value)])
            }
        }
        "custom" => {
            let header_name = value_of(normalized, &["header", "key"], &resolve);
            let header_name = if header_name.is_empty() { "Authorization".into() } else { header_name };
            HashMap::from([(header_name, value_of(normalized, &["value", "token"], &resolve))])
        }
        _ => HashMap::new(),
    }
}

#[derive(Debug)]
pub struct OauthJob {
    pub cache_key: String,
    pub token_var: String,
    pub refresh_var: String,
    pub url: String,
    pub form: Vec<(String, String)>,
}

#[derive(Debug)]
pub enum OauthNeed {
    /// No OAuth spec on this request.
    None,
    /// `token_var` should hold `access`.
    Use { token_var: String, access: String },
    Fetch(OauthJob),
    Failed(String),
}

/// Decide whether this request can use a token, must fetch one, or needs a browser sign-in.
pub fn oauth_need<F>(chain: &[Value], resolve: F, vars: &HashMap<String, String>) -> OauthNeed
where
    F: Fn(&str) -> String,
{
    let Some(spec) = effective_auth(chain) else { return OauthNeed::None };
    if spec.get("type").and_then(|v| v.as_str()) != Some("oauth2") {
        return OauthNeed::None;
    }
    let token_url = value_of(&spec, &["token_url"], &resolve);
    let client_id = value_of(&spec, &["client_id"], &resolve);
    let client_secret = value_of(&spec, &["client_secret"], &resolve);
    let scope = value_of(&spec, &["scope"], &resolve);
    let token_var = {
        let name = value_of(&spec, &["token_var"], &resolve);
        if name.is_empty() { "access_token".into() } else { name }
    };
    let refresh_var = format!("{token_var}_refresh");
    let grant = spec.get("grant").and_then(|v| v.as_str()).unwrap_or("").trim().to_lowercase();
    let grant = if grant.is_empty() {
        if spec.get("auth_url").and_then(|v| v.as_str()).is_some_and(|s| !s.trim().is_empty()) {
            "authorization_code"
        } else {
            "client_credentials"
        }
    } else {
        grant.as_str()
    };
    if token_url.is_empty() || client_id.is_empty() {
        return OauthNeed::Failed("[oauth] Token URL and client ID are required.".into());
    }
    let cache_key = format!("{token_url}\n{client_id}\n{grant}");
    if let Some((access, _)) = cached(&cache_key) {
        return OauthNeed::Use { token_var, access };
    }
    let refresh = vars.get(&refresh_var).cloned().unwrap_or_default();
    if !refresh.is_empty() {
        let mut form = vec![
            ("grant_type".into(), "refresh_token".into()),
            ("refresh_token".into(), refresh),
            ("client_id".into(), client_id),
        ];
        if !client_secret.is_empty() {
            form.push(("client_secret".into(), client_secret));
        }
        return OauthNeed::Fetch(OauthJob { cache_key, token_var, refresh_var, url: token_url, form });
    }
    if grant == "client_credentials" {
        let mut form = vec![
            ("grant_type".into(), "client_credentials".into()),
            ("client_id".into(), client_id),
        ];
        if !client_secret.is_empty() {
            form.push(("client_secret".into(), client_secret));
        }
        if !scope.is_empty() {
            form.push(("scope".into(), scope));
        }
        return OauthNeed::Fetch(OauthJob { cache_key, token_var, refresh_var, url: token_url, form });
    }
    if let Some(existing) = vars.get(&token_var).filter(|s| !s.is_empty()) {
        return OauthNeed::Use { token_var, access: existing.clone() };
    }
    OauthNeed::Failed("[oauth] Sign in to get a token. Client credentials can fetch one automatically; authorization code needs the Sign in button.".into())
}

pub fn auth_chain(inherited: &[Value], own: Option<&Value>) -> Vec<Value> {
    let mut chain = inherited.to_vec();
    if let Some(auth) = own {
        if !auth.is_null() {
            chain.push(auth.clone());
        }
    }
    chain
}

/// Insert `name`, replacing any header with the same name regardless of case.
pub fn insert_header(headers: &mut HashMap<String, String>, name: &str, value: String) {
    headers.retain(|k, _| !k.eq_ignore_ascii_case(name));
    headers.insert(name.to_string(), value);
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn id(s: &str) -> String {
        s.to_string()
    }

    #[test]
    fn bearer_header_uses_the_resolved_token() {
        let spec = effective_auth(&[json!({"type": "bearer", "token": "{{token}}"})]).unwrap();
        let headers = resolve_auth_headers(Some(&spec), id);
        assert_eq!(headers.get("Authorization").map(String::as_str), Some("Bearer {{token}}"));
    }

    #[test]
    fn client_credentials_builds_a_token_request() {
        let chain = vec![json!({
            "type": "oauth2",
            "grant": "client_credentials",
            "token_url": "https://idp.example/token",
            "client_id": "app",
            "client_secret": "sekret",
            "scope": "read"
        })];
        match oauth_need(&chain, id, &HashMap::new()) {
            OauthNeed::Fetch(job) => {
                assert_eq!(job.url, "https://idp.example/token");
                assert!(job.form.iter().any(|(k, v)| k == "grant_type" && v == "client_credentials"));
                assert!(job.form.iter().any(|(k, v)| k == "client_secret" && v == "sekret"));
                assert_eq!(job.token_var, "access_token");
            }
            other => panic!("expected a token fetch, got {other:?}"),
        }
    }

    #[test]
    fn authorization_code_without_a_token_asks_to_sign_in() {
        let chain = vec![json!({
            "type": "oauth2",
            "grant": "authorization_code",
            "token_url": "https://idp.example/token",
            "auth_url": "https://idp.example/authorize",
            "client_id": "app"
        })];
        match oauth_need(&chain, id, &HashMap::new()) {
            OauthNeed::Failed(msg) => assert!(msg.contains("Sign in"), "{msg}"),
            _ => panic!("expected a sign-in message"),
        }
    }

    #[test]
    fn refresh_token_is_preferred_over_a_new_sign_in() {
        let chain = vec![json!({
            "type": "oauth2",
            "grant": "authorization_code",
            "token_url": "https://idp.example/token",
            "client_id": "app",
            "token_var": "access_token"
        })];
        let vars = HashMap::from([("access_token_refresh".into(), "r1".into())]);
        match oauth_need(&chain, id, &vars) {
            OauthNeed::Fetch(job) => {
                assert!(job.form.iter().any(|(k, v)| k == "grant_type" && v == "refresh_token"));
                assert!(job.form.iter().any(|(k, v)| k == "refresh_token" && v == "r1"));
            }
            _ => panic!("expected a refresh"),
        }
    }

    #[test]
    fn none_stops_a_folder_bearer() {
        let chain = vec![
            json!({"type": "bearer", "token": "folder"}),
            json!({"type": "none"}),
        ];
        let spec = effective_auth(&chain).unwrap();
        assert!(resolve_auth_headers(Some(&spec), id).is_empty());
    }
}
