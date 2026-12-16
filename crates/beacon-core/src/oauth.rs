//! OAuth 2.0 token endpoint client. The browser sign-in dance lives in the server;
//! this only exchanges a client-credentials or refresh grant for tokens.

use reqwest::Client;
use serde_json::Value;
use std::time::Duration;

pub struct TokenSet {
    pub access_token: String,
    pub refresh_token: String,
    pub expires_in: Option<u64>,
}

pub async fn fetch_token(url: &str, form: &[(String, String)]) -> Result<TokenSet, String> {
    let client = Client::builder()
        .timeout(Duration::from_secs(20))
        .build()
        .map_err(|e| format!("Could not start the token request: {e}"))?;
    let response = client
        .post(url)
        .form(form)
        .send()
        .await
        .map_err(|e| format!("Token endpoint unreachable: {}", crate::transport::describe_error(&e)))?;
    let status = response.status();
    let text = response.text().await.map_err(|e| format!("Token endpoint returned an unreadable body: {e}"))?;
    if !status.is_success() {
        let snippet: String = text.chars().take(180).collect();
        return Err(format!("Token endpoint returned {status}: {snippet}"));
    }
    let body: Value = serde_json::from_str(&text).map_err(|_| "Token endpoint did not return JSON".to_string())?;
    let access = body.get("access_token").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
    if access.is_empty() {
        return Err("Token endpoint did not return an access_token".into());
    }
    let refresh = body.get("refresh_token").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let expires_in = body.get("expires_in").and_then(|v| v.as_u64().or_else(|| v.as_str().and_then(|s| s.parse().ok())));
    Ok(TokenSet { access_token: access, refresh_token: refresh, expires_in })
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    #[tokio::test]
    async fn exchanges_a_client_credentials_form_for_an_access_token() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut buf = vec![0u8; 4096];
            let _ = sock.read(&mut buf).await;
            let body = br#"{"access_token":"atk","refresh_token":"rtk","expires_in":60}"#;
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                body.len()
            );
            let _ = sock.write_all(resp.as_bytes()).await;
            let _ = sock.write_all(body).await;
        });

        let set = fetch_token(
            &format!("http://127.0.0.1:{port}/token"),
            &[
                ("grant_type".into(), "client_credentials".into()),
                ("client_id".into(), "app".into()),
            ],
        )
        .await
        .unwrap();
        assert_eq!(set.access_token, "atk");
        assert_eq!(set.refresh_token, "rtk");
        assert_eq!(set.expires_in, Some(60));
    }
}
