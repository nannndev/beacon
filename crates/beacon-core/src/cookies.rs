//! Process-wide cookie jar. A `Set-Cookie` on one response is sent on the next
//! request to the same host, unless that request already sets its own `Cookie` header.
//!
//! Cookies belong to a scope (the project id in the server), so projects that test the
//! same host at the same time keep separate sessions. The empty scope holds cookies saved
//! before scopes existed; every scope can use one until it receives its own.
//!
//! shortcut: path defaults to `/` when the cookie omits Path, so a cookie set on
//! `/login` is also sent to `/users`. Upgrade to RFC path-default if that leaks
//! a cookie onto a sibling path the user did not expect.

use parking_lot::Mutex;
use std::sync::LazyLock;
use std::time::{SystemTime, UNIX_EPOCH};

struct StoredCookie {
    scope: String,
    name: String,
    value: String,
    domain: String,
    host_only: bool,
    secure: bool,
    expires_unix: Option<i64>,
}

static JAR: LazyLock<Mutex<Vec<StoredCookie>>> = LazyLock::new(|| Mutex::new(Vec::new()));
static PATH: LazyLock<Mutex<Option<std::path::PathBuf>>> = LazyLock::new(|| Mutex::new(None));

fn now_unix() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs() as i64).unwrap_or(0)
}

pub fn set_store_path(path: std::path::PathBuf) {
    if let Ok(text) = std::fs::read_to_string(&path) {
        if let Ok(rows) = serde_json::from_str::<Vec<serde_json::Value>>(&text) {
            let mut jar = JAR.lock();
            jar.clear();
            for row in rows {
                let Some(name) = row.get("name").and_then(|v| v.as_str()) else { continue };
                jar.push(StoredCookie {
                    scope: row.get("scope").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                    name: name.to_string(),
                    value: row.get("value").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                    domain: row.get("domain").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                    host_only: row.get("host_only").and_then(|v| v.as_bool()).unwrap_or(true),
                    secure: row.get("secure").and_then(|v| v.as_bool()).unwrap_or(false),
                    expires_unix: row.get("expires_unix").and_then(|v| v.as_i64()),
                });
            }
        }
    }
    *PATH.lock() = Some(path);
}

fn persist() {
    let Some(path) = PATH.lock().clone() else { return };
    let rows: Vec<serde_json::Value> = JAR
        .lock()
        .iter()
        .filter(|c| c.expires_unix.is_none_or(|t| t > now_unix()))
        .map(|c| {
            serde_json::json!({
                "scope": c.scope,
                "name": c.name,
                "value": c.value,
                "domain": c.domain,
                "host_only": c.host_only,
                "secure": c.secure,
                "expires_unix": c.expires_unix,
            })
        })
        .collect();
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    if let Ok(text) = serde_json::to_string(&rows) {
        let _ = std::fs::write(path, text);
    }
}

struct UrlParts {
    https: bool,
    host: String,
}

fn parts_of(url: &str) -> Option<UrlParts> {
    let rest = url.split_once("://")?;
    let https = rest.0.eq_ignore_ascii_case("https");
    let host = rest.1.split(['/', '?', '#']).next().unwrap_or("").split('@').next_back().unwrap_or("");
    let host = host.split(':').next().unwrap_or("").trim().to_ascii_lowercase();
    if host.is_empty() {
        return None;
    }
    Some(UrlParts { https, host })
}

fn parse_set_cookie(scope: &str, header: &str, host: &str) -> Option<StoredCookie> {
    let mut pieces = header.split(';');
    let pair = pieces.next()?.trim();
    let (name, value) = pair.split_once('=')?;
    let name = name.trim();
    if name.is_empty() {
        return None;
    }
    let mut domain = host.to_string();
    let mut host_only = true;
    let mut secure = false;
    let mut max_age: Option<i64> = None;
    for attr in pieces {
        let attr = attr.trim();
        let (key, raw) = attr.split_once('=').map(|(k, v)| (k.trim(), v.trim())).unwrap_or((attr, ""));
        if key.eq_ignore_ascii_case("domain") && !raw.is_empty() {
            domain = raw.trim_start_matches('.').to_ascii_lowercase();
            host_only = false;
        } else if key.eq_ignore_ascii_case("max-age") {
            max_age = raw.parse().ok();
        } else if key.eq_ignore_ascii_case("secure") {
            secure = true;
        }
    }
    let expires_unix = max_age.map(|age| now_unix() + age);
    Some(StoredCookie {
        scope: scope.to_string(),
        name: name.to_string(),
        value: value.trim().to_string(),
        domain,
        host_only,
        secure,
        expires_unix,
    })
}

fn host_matches(cookie: &StoredCookie, host: &str) -> bool {
    if cookie.host_only {
        cookie.domain == host
    } else {
        host == cookie.domain || host.ends_with(&format!(".{}", cookie.domain))
    }
}

/// Remember every `Set-Cookie` from a response to `url`.
pub fn remember(scope: &str, url: &str, set_cookies: &[String]) {
    let Some(parts) = parts_of(url) else { return };
    let mut jar = JAR.lock();
    for header in set_cookies {
        let Some(cookie) = parse_set_cookie(scope, header, &parts.host) else { continue };
        if cookie.expires_unix.is_some_and(|t| t <= now_unix()) || cookie.value.is_empty() {
            // Also forget an unscoped cookie, or it would bring the ended session back.
            jar.retain(|c| !(c.name == cookie.name && c.domain == cookie.domain && (c.scope == scope || c.scope.is_empty())));
            continue;
        }
        if let Some(existing) = jar.iter_mut().find(|c| c.scope == scope && c.name == cookie.name && c.domain == cookie.domain) {
            *existing = cookie;
        } else {
            jar.push(cookie);
        }
    }
    drop(jar);
    // shortcut: one file write per Set-Cookie. Fine for Send; a high-RPS run that sets cookies rewrites cookies.json every response.
    persist();
}

/// `Cookie` header for `url`, or `None` when the jar has nothing for that host.
pub fn header_for(scope: &str, url: &str) -> Option<String> {
    let parts = parts_of(url)?;
    let now = now_unix();
    let jar = JAR.lock();
    let usable: Vec<&StoredCookie> = jar
        .iter()
        .filter(|c| c.scope == scope || c.scope.is_empty())
        .filter(|c| c.expires_unix.is_none_or(|t| t > now))
        .filter(|c| !c.secure || parts.https)
        .filter(|c| host_matches(c, &parts.host))
        .collect();
    let pairs: Vec<String> = usable
        .iter()
        .filter(|c| c.scope == scope || !usable.iter().any(|own| own.scope == scope && own.name == c.name))
        .map(|c| format!("{}={}", c.name, c.value))
        .collect();
    if pairs.is_empty() {
        None
    } else {
        Some(pairs.join("; "))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_set_cookie_is_sent_on_the_next_request_to_that_host() {
        remember("", "https://jar-a.example/login", &["session=abc; Path=/; HttpOnly".into()]);
        let header = header_for("", "https://jar-a.example/users").unwrap();
        assert!(header.contains("session=abc"), "{header}");
        assert!(header_for("", "https://jar-b.example/users").is_none());
    }

    #[test]
    fn an_expired_max_age_drops_the_cookie() {
        remember("", "https://jar-c.example/login", &["gone=1; Max-Age=0".into()]);
        let header = header_for("", "https://jar-c.example/login").unwrap_or_default();
        assert!(!header.contains("gone=1"), "{header}");
    }

    #[test]
    fn projects_keep_separate_sessions_on_the_same_host() {
        let url = "https://jar-d.example/me";
        remember("", url, &["session=old".into()]);
        remember("a", url, &["session=alice".into()]);
        assert_eq!(header_for("a", url).unwrap(), "session=alice");
        assert_eq!(header_for("b", url).unwrap(), "session=old");
        remember("b", url, &["session=bob".into()]);
        assert_eq!(header_for("a", url).unwrap(), "session=alice");
        assert_eq!(header_for("b", url).unwrap(), "session=bob");

        remember("a", url, &["session=; Max-Age=0".into()]);
        assert!(header_for("a", url).is_none());
        assert_eq!(header_for("b", url).unwrap(), "session=bob");
    }
}
