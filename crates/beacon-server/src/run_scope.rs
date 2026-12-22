//! The project and environment a run belongs to, fixed when the run starts.
//! Users can open another project while a run is in flight, so nothing after the
//! start may look at "the active project" again.

use crate::state::AppState;
use crate::store::Store;
use axum::{http::StatusCode, response::Json};
use beacon_core::{EndpointTest, TestConfig};
use serde_json::{json, Value};
use std::collections::HashMap;

type ApiError = (StatusCode, Json<Value>);

#[derive(Debug, Clone)]
pub struct RunScope {
    pub project_id: String,
    pub project_name: String,
    pub environment_id: Option<String>,
    pub config: TestConfig,
}

impl RunScope {
    /// Reads the optional `project_id` / `environment_id` of a request body; both
    /// default to what is active now.
    pub fn resolve(state: &AppState, payload: &Value) -> Result<Self, ApiError> {
        let id = |key: &str| payload.get(key).and_then(|v| v.as_str()).filter(|s| !s.is_empty());
        let missing = |detail: &str| (StatusCode::NOT_FOUND, Json(json!({ "detail": detail })));

        let store = state.store.read();
        let project = match id("project_id") {
            Some(pid) => store.projects.iter().find(|p| p.id == pid).ok_or_else(|| missing("Project not found"))?,
            None => match store.get_active_project() {
                Some(p) => p,
                None => {
                    return Ok(Self {
                        project_id: "unknown".into(),
                        project_name: "Unknown project".into(),
                        environment_id: None,
                        config: store.current_config.clone(),
                    })
                }
            },
        };
        let active_env = Store::get_active_env(project).map(|e| e.id.clone());
        let environment_id = match id("environment_id") {
            Some(eid) if project.environments.iter().any(|e| e.id == eid) => Some(eid.to_string()),
            Some(_) => return Err(missing("Environment not found")),
            None => active_env.clone(),
        };

        let is_active = store.get_active_project().map(|p| &p.id) == Some(&project.id);
        let config = if is_active && environment_id == active_env {
            store.current_config.clone()
        } else {
            let mut scoped = project.clone();
            scoped.current_environment_id = environment_id.clone();
            let mut config = store.config_for(&scoped);
            if is_active {
                // The active project's unsaved endpoint edits live in current_config.
                config.tests = store.current_config.tests.clone();
            }
            config
        };

        Ok(Self { project_id: project.id.clone(), project_name: project.name.clone(), environment_id, config })
    }

    pub fn find_test(&self, id: &str) -> Option<EndpointTest> {
        self.config.tests.iter().find(|t| t.id == id).cloned()
    }

    /// Writes extracted values back to the environment the run started with, whichever
    /// project is open now. In memory only; call `Store::save` once the run ends.
    pub fn store_extracted(&self, state: &AppState, names: &[String]) {
        let values: HashMap<String, String> = {
            let vars = self.config.variables.read();
            names.iter().filter_map(|n| vars.get(n).map(|v| (n.clone(), v.clone()))).collect()
        };
        if !values.is_empty() {
            state.store.write().apply_extracted(&self.project_id, self.environment_id.as_deref(), &values);
        }
    }
}
