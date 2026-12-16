//! Authorization-code sign-in. A loopback listener catches the redirect, then the
//! token endpoint is called with PKCE. Client-credentials grants do not come through here.

use base64::Engine;
use beacon_core::oauth::fetch_token;
use parking_lot::Mutex;
use rand::RngCore;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::sync::Notify;
use uuid::Uuid;

struct Pending {
    result: Arc<Mutex<Option<Result<Value, String>>>>,
    notify: Arc<Notify>,
}

static PENDING: Mutex<Option<HashMap<String, Pending>>> = Mutex::new(None);

fn pending_map() -> parking_lot::MutexGuard<'static, Option<HashMap<String, Pending>>> {
    let mut guard = PENDING.lock();
    if guard.is_none() {
        *guard = Some(HashMap::new());
    }
    guard
}

fn encode(bytes: &[u8]) -> String {
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes)
}

fn form_encode(value: &str) -> String {
    let mut out = String::new();
    for b in value.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => out.push(b as char),
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

pub struct Started {
    pub id: String,
    pub url: String,
}

pub async fn start(body: &Value) -> Result<Started, String> {
    let auth_url = text(body, "auth_url");
    let token_url = text(body, "token_url");
    let client_id = text(body, "client_id");
    let client_secret = text(body, "client_secret");
    let scope = text(body, "scope");
    let token_var = {
        let name = text(body, "token_var");
        if name.is_empty() { "access_token".into() } else { name }
    };
    if auth_url.is_empty() || token_url.is_empty() || client_id.is_empty() {
        return Err("Authorization URL, token URL, and client ID are required.".into());
    }

    let listener = TcpListener::bind("127.0.0.1:0").await.map_err(|e| format!("Could not open a local callback: {e}"))?;
    let port = listener.local_addr().map_err(|e| e.to_string())?.port();
    let redirect = format!("http://127.0.0.1:{port}/callback");
    let mut verifier_bytes = [0u8; 32];
    rand::rngs::OsRng.fill_bytes(&mut verifier_bytes);
    let verifier = encode(&verifier_bytes);
    let challenge = encode(&Sha256::digest(verifier.as_bytes()));
    let mut state_bytes = [0u8; 16];
    rand::rngs::OsRng.fill_bytes(&mut state_bytes);
    let state = encode(&state_bytes);

    let mut url = format!(
        "{auth_url}{}response_type=code&client_id={}&redirect_uri={}&state={}&code_challenge={}&code_challenge_method=S256",
        if auth_url.contains('?') { '&' } else { '?' },
        form_encode(&client_id),
        form_encode(&redirect),
        form_encode(&state),
        form_encode(&challenge),
    );
    if !scope.is_empty() {
        url.push_str("&scope=");
        url.push_str(&form_encode(&scope));
    }

    let id = Uuid::new_v4().simple().to_string();
    let slot = Arc::new(Mutex::new(None));
    let notify = Arc::new(Notify::new());
    pending_map().as_mut().unwrap().insert(id.clone(), Pending { result: Arc::clone(&slot), notify: Arc::clone(&notify) });

    let token_url_bg = token_url.clone();
    let client_id_bg = client_id.clone();
    let client_secret_bg = client_secret.clone();
    let token_var_bg = token_var.clone();
    tokio::spawn(async move {
        let outcome = accept_code(listener, &state, &verifier, &token_url_bg, &client_id_bg, &client_secret_bg, &redirect, &token_var_bg).await;
        *slot.lock() = Some(outcome);
        notify.notify_waiters();
    });

    Ok(Started { id, url })
}

pub async fn finish(id: &str) -> Result<Value, String> {
    let pending = pending_map().as_ref().and_then(|m| m.get(id)).map(|p| Pending {
        result: Arc::clone(&p.result),
        notify: Arc::clone(&p.notify),
    });
    let Some(pending) = pending else { return Err("That sign-in has expired. Start it again.".into()) };
    let deadline = tokio::time::Instant::now() + Duration::from_secs(180);
    loop {
        if let Some(result) = pending.result.lock().clone() {
            pending_map().as_mut().unwrap().remove(id);
            return result;
        }
        let left = deadline.saturating_duration_since(tokio::time::Instant::now());
        if left.is_zero() {
            pending_map().as_mut().unwrap().remove(id);
            return Err("Sign-in timed out before the browser came back.".into());
        }
        let _ = tokio::time::timeout(left, pending.notify.notified()).await;
    }
}

async fn accept_code(
    listener: TcpListener,
    expected_state: &str,
    verifier: &str,
    token_url: &str,
    client_id: &str,
    client_secret: &str,
    redirect: &str,
    token_var: &str,
) -> Result<Value, String> {
    let (mut sock, _) = tokio::time::timeout(Duration::from_secs(180), listener.accept())
        .await
        .map_err(|_| "Sign-in timed out before the browser came back.".to_string())?
        .map_err(|e| format!("Callback failed: {e}"))?;
    let mut buf = vec![0u8; 8192];
    let n = match tokio::time::timeout(Duration::from_secs(5), sock.read(&mut buf)).await {
        Ok(Ok(n)) => n,
        _ => 0,
    };
    let req = String::from_utf8_lossy(&buf[..n]);
    let query = req.split_whitespace().nth(1).unwrap_or("").split('?').nth(1).unwrap_or("");
    let params = query_map(query);
    let page = |title: &str, message: &str| format!("HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nConnection: close\r\n\r\n<!doctype html><title>{title}</title><p style=\"font-family:sans-serif\">{message}</p>");
    if params.get("state").map(String::as_str) != Some(expected_state) {
        let _ = sock.write_all(page("Beacon", "Sign-in failed: the state did not match. Close this window and try again.").as_bytes()).await;
        return Err("The sign-in response did not match this request.".into());
    }
    if let Some(err) = params.get("error") {
        let _ = sock.write_all(page("Beacon", "The identity provider declined the sign-in. Close this window and try again.").as_bytes()).await;
        return Err(format!("Identity provider returned {err}."));
    }
    let Some(code) = params.get("code").cloned() else {
        let _ = sock.write_all(page("Beacon", "No authorization code was returned.").as_bytes()).await;
        return Err("No authorization code was returned.".into());
    };
    let _ = sock.write_all(page("Beacon", "Signed in. You can close this window and return to Beacon.").as_bytes()).await;

    let mut form = vec![
        ("grant_type".into(), "authorization_code".into()),
        ("code".into(), code),
        ("redirect_uri".into(), redirect.to_string()),
        ("client_id".into(), client_id.to_string()),
        ("code_verifier".into(), verifier.to_string()),
    ];
    if !client_secret.is_empty() {
        form.push(("client_secret".into(), client_secret.to_string()));
    }
    let tokens = fetch_token(token_url, &form).await?;
    let cache_key = format!("{token_url}\n{client_id}\nauthorization_code");
    beacon_core::auth::remember_token(&cache_key, &tokens.access_token, &tokens.refresh_token, tokens.expires_in);
    Ok(serde_json::json!({
        "access_token": tokens.access_token,
        "refresh_token": tokens.refresh_token,
        "expires_in": tokens.expires_in,
        "token_var": token_var,
    }))
}

fn text(body: &Value, key: &str) -> String {
    body.get(key).and_then(|v| v.as_str()).unwrap_or("").trim().to_string()
}

fn query_map(query: &str) -> HashMap<String, String> {
    let mut out = HashMap::new();
    for pair in query.split('&') {
        if pair.is_empty() {
            continue;
        }
        let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
        out.insert(decode(k), decode(v));
    }
    out
}

fn decode(value: &str) -> String {
    let value = value.replace('+', " ");
    let bytes = value.as_bytes();
    let mut out = Vec::new();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(n) = u8::from_str_radix(std::str::from_utf8(&bytes[i + 1..i + 3]).unwrap_or(""), 16) {
                out.push(n);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}
