use crate::sends;
use axum::extract::Query;
use axum::response::Json;
use serde::Deserialize;
use serde_json::json;

#[derive(Deserialize)]
pub struct SendListQuery {
    #[serde(default)]
    pub test_id: String,
}

pub async fn list_sends(Query(query): Query<SendListQuery>) -> Json<serde_json::Value> {
    Json(json!({ "items": sends::list(&query.test_id) }))
}
