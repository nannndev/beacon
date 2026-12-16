use crate::oauth_flow;
use crate::state::AppState;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::response::Json;
use serde_json::{json, Value};

pub async fn oauth_start(Json(body): Json<Value>) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    match oauth_flow::start(&body).await {
        Ok(started) => Ok(Json(json!({ "id": started.id, "url": started.url }))),
        Err(err) => Err((StatusCode::BAD_REQUEST, Json(json!({ "detail": err })))),
    }
}

pub async fn oauth_finish(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let tokens = match oauth_flow::finish(&id).await {
        Ok(tokens) => tokens,
        Err(err) => return Err((StatusCode::BAD_REQUEST, Json(json!({ "detail": err })))),
    };
    let token_var = tokens.get("token_var").and_then(|v| v.as_str()).unwrap_or("access_token").to_string();
    let access = tokens.get("access_token").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let refresh = tokens.get("refresh_token").and_then(|v| v.as_str()).unwrap_or("").to_string();
    if access.is_empty() {
        return Err((StatusCode::BAD_REQUEST, Json(json!({ "detail": "The token endpoint did not return an access token." }))));
    }
    {
        let store = state.store.write();
        store.current_config.variables.write().insert(token_var.clone(), access);
        if !refresh.is_empty() {
            store.current_config.variables.write().insert(format!("{token_var}_refresh"), refresh);
        }
    }
    {
        let mut store = state.store.write();
        let _ = store.save();
    }
    Ok(Json(json!({
        "ok": true,
        "token_var": token_var,
        "expires_in": tokens.get("expires_in").cloned().unwrap_or(Value::Null),
    })))
}
