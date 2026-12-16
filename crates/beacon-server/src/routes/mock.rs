//! Serves an endpoint's saved mock baseline at `/mock/projects/{id}/{path}`.

use crate::state::AppState;
use axum::body::Body;
use axum::extract::{Request, State};
use axum::http::{Response, StatusCode};
use axum::response::IntoResponse;
use beacon_core::templating::TemplateResolver;

pub async fn mock_hit(State(state): State<AppState>, req: Request) -> Response<Body> {
    let path = req.uri().path().to_string();
    let method = req.method().as_str().to_string();
    let Some(project_id) = path.strip_prefix("/mock/projects/").map(|rest| rest.split('/').next().unwrap_or("")) else {
        return missing("Not a mock URL");
    };
    if project_id.is_empty() {
        return missing("Project id is missing");
    }
    let suffix = path.trim_start_matches(&format!("/mock/projects/{project_id}"));
    let suffix = if suffix.is_empty() { "/" } else { suffix };

    let store = state.store.read();
    let Some(project) = store.projects.iter().find(|p| p.id == project_id) else {
        return missing("Project not found");
    };
    let config = store.config_for(project);
    drop(store);

    let mut matches: Vec<_> = config
        .tests
        .iter()
        .filter(|test| test.method.eq_ignore_ascii_case(&method) || method.eq_ignore_ascii_case("HEAD"))
        .filter(|test| test.mock_response.as_ref().and_then(|m| m.get("enabled")).and_then(|v| v.as_bool()).unwrap_or(false))
        .filter(|test| paths_match(&endpoint_path(&test.url), suffix))
        .collect();
    matches.sort_by_key(|test| wildcard_count(&endpoint_path(&test.url)));
    let Some(test) = matches.first() else {
        return missing("No enabled mock matches this method and path");
    };
    let mock = active_example(test.mock_response.as_ref().unwrap());
    let status = mock.get("status").and_then(|v| v.as_u64()).unwrap_or(200) as u16;
    let resolver = TemplateResolver::new(std::sync::Arc::clone(&config.variables));
    let body = match mock.get("body") {
        Some(serde_json::Value::String(s)) => resolver.resolve_str(s, None),
        Some(other) => resolver.resolve_str(&other.to_string(), None),
        None => String::new(),
    };
    let mut response = Response::builder().status(StatusCode::from_u16(status).unwrap_or(StatusCode::OK));
    if let Some(headers) = mock.get("headers").and_then(|v| v.as_object()) {
        for (k, v) in headers {
            let value = match v {
                serde_json::Value::String(s) => s.clone(),
                other => other.to_string(),
            };
            response = response.header(k, value);
        }
    }
    response.body(Body::from(body)).unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

fn missing(message: &str) -> Response<Body> {
    Response::builder()
        .status(StatusCode::NOT_FOUND)
        .header("content-type", "application/json")
        .body(Body::from(format!(r#"{{"detail":"{message}"}}"#)))
        .unwrap()
}

/// The selected example, or the top-level baseline when the list is empty.
fn active_example(mock: &serde_json::Value) -> &serde_json::Value {
    let Some(examples) = mock.get("examples").and_then(|v| v.as_array()) else { return mock };
    if examples.is_empty() {
        return mock;
    }
    let index = mock.get("active").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
    examples.get(index).or_else(|| examples.first()).unwrap_or(mock)
}

fn endpoint_path(url: &str) -> String {
    let no_query = url.split(['?', '#']).next().unwrap_or(url).replace("{{base_url}}", "");
    let path = if let Some((_, rest)) = no_query.split_once("://") {
        rest.find('/').map(|i| rest[i..].to_string()).unwrap_or_else(|| "/".into())
    } else if no_query.starts_with('/') {
        no_query
    } else {
        format!("/{no_query}")
    };
    if path.is_empty() { "/".into() } else { path }
}

fn wildcard_count(pattern: &str) -> usize {
    pattern.split('/').filter(|s| (s.starts_with('{') && s.ends_with('}')) || s.starts_with(':')).count()
}

fn paths_match(pattern: &str, actual: &str) -> bool {
    let pat: Vec<&str> = pattern.split('/').filter(|s| !s.is_empty()).collect();
    let act: Vec<&str> = actual.split('/').filter(|s| !s.is_empty()).collect();
    if pat.len() != act.len() {
        return false;
    }
    pat.iter().zip(act).all(|(p, a)| (p.starts_with('{') && p.ends_with('}')) || p.starts_with(':') || *p == a)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_templated_url_matches_the_mock_path_and_a_parameter() {
        assert_eq!(endpoint_path("{{base_url}}/users/{{id}}"), "/users/{{id}}");
        assert!(paths_match("/users/{id}", "/users/7"));
        assert!(!paths_match("/users/{id}", "/users/7/posts"));
        assert!(paths_match(&endpoint_path("https://api.example/health"), "/health"));
    }

    #[test]
    fn the_active_example_is_served_instead_of_the_baseline() {
        let mock = serde_json::json!({
            "status": 200,
            "body": "baseline",
            "active": 1,
            "examples": [
                {"status": 200, "body": "ok"},
                {"status": 401, "body": "nope"}
            ]
        });
        let served = active_example(&mock);
        assert_eq!(served["status"], 401);
        assert_eq!(served["body"], "nope");
        assert_eq!(active_example(&serde_json::json!({"status": 200, "body": "only"}))["body"], "only");
    }
}
