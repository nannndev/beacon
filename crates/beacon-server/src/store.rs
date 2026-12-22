use beacon_core::{EndpointTest, TestConfig};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::PathBuf;
use uuid::Uuid;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Environment {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub base_url: String,
    #[serde(default)]
    pub variables: HashMap<String, Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Project {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub template_id: Option<String>,
    #[serde(default)]
    pub environments: Vec<Environment>,
    #[serde(default)]
    pub current_environment_id: Option<String>,
    #[serde(default)]
    pub notifications: Option<Value>,
    #[serde(default)]
    pub shared_origin: Option<Value>,
    #[serde(default)]
    pub file_sync: Option<Value>,
    #[serde(default)]
    pub items: Option<Vec<Value>>,
    #[serde(default)]
    pub tests: Option<Vec<Value>>,
    #[serde(default)]
    pub auth: Option<Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PersistedData {
    pub current_project_id: Option<String>,
    pub projects: Vec<Project>,
    #[serde(default)]
    pub global_variables: HashMap<String, Value>,
}

#[derive(Debug)]
pub struct Store {
    pub file_path: PathBuf,
    pub projects: Vec<Project>,
    pub current_project_id: Option<String>,
    pub global_variables: HashMap<String, Value>,
    pub current_config: TestConfig,
}

impl Store {
    pub fn new() -> Self {
        Self::open(std::env::var_os("BEACON_DATA_DIR").map_or_else(|| PathBuf::from("config"), PathBuf::from))
    }

    /// Uses `data_dir` instead of `BEACON_DATA_DIR`, which every thread of the process shares.
    pub fn open(data_dir: impl AsRef<std::path::Path>) -> Self {
        let mut store = Self {
            file_path: data_dir.as_ref().join("tests.json"),
            projects: Vec::new(),
            current_project_id: None,
            global_variables: HashMap::new(),
            current_config: TestConfig::new(String::new(), HashMap::new(), Vec::new()),
        };
        store.load();
        store
    }

    pub fn load(&mut self) {
        if self.file_path.exists() {
            if let Ok(content) = fs::read_to_string(&self.file_path) {
                if let Ok(data) = serde_json::from_str::<PersistedData>(&content) {
                    self.projects = data.projects;
                    self.current_project_id = data.current_project_id;
                    self.global_variables = data.global_variables;
                }
            }
        }

        if self.projects.is_empty() {
            let pid = Uuid::new_v4().to_string();
            let env_id = Uuid::new_v4().to_string();
            let default_env = Environment {
                id: env_id.clone(),
                name: "Default".into(),
                base_url: "https://jsonplaceholder.typicode.com".into(),
                variables: HashMap::new(),
            };
            let default_project = Project {
                id: pid.clone(),
                name: "Default Project".into(),
                template_id: Some("jsonplaceholder-v1".into()),
                environments: vec![default_env],
                current_environment_id: Some(env_id),
                notifications: None,
                shared_origin: None,
                file_sync: None,
                items: Some(Vec::new()),
                tests: None,
                auth: None,
            };
            self.projects.push(default_project);
            self.current_project_id = Some(pid);
        }

        self.sync_current_config();
    }

    pub fn get_active_project(&self) -> Option<&Project> {
        if let Some(ref pid) = self.current_project_id {
            if let Some(p) = self.projects.iter().find(|p| p.id == *pid) {
                return Some(p);
            }
        }
        self.projects.first()
    }

    pub fn get_active_project_mut(&mut self) -> Option<&mut Project> {
        let pid = self.current_project_id.clone();
        if let Some(ref id) = pid {
            if let Some(idx) = self.projects.iter().position(|p| p.id == *id) {
                return Some(&mut self.projects[idx]);
            }
        }
        self.projects.first_mut()
    }

    pub fn get_active_env<'a>(project: &'a Project) -> Option<&'a Environment> {
        if let Some(ref env_id) = project.current_environment_id {
            if let Some(env) = project.environments.iter().find(|e| e.id == *env_id) {
                return Some(env);
            }
        }
        project.environments.first()
    }

    pub fn sync_current_config(&mut self) {
        if self.projects.is_empty() {
            return;
        }

        let pid = if let Some(ref id) = self.current_project_id {
            id.clone()
        } else {
            let id = self.projects[0].id.clone();
            self.current_project_id = Some(id.clone());
            id
        };

        let proj = self.projects.iter().find(|p| p.id == pid).unwrap_or(&self.projects[0]);
        self.current_config = self.config_for(proj);
    }

    /// Runnable config (vars, base URL, flattened endpoints with inherited auth) for one project.
    pub fn config_for(&self, proj: &Project) -> TestConfig {
        let env = Self::get_active_env(proj);

        let mut effective_vars: HashMap<String, String> = HashMap::new();
        for (k, v) in &self.global_variables {
            effective_vars.insert(
                k.clone(),
                match v {
                    Value::String(s) => s.clone(),
                    other => other.to_string(),
                },
            );
        }
        let base_url = if let Some(e) = env {
            for (k, v) in &e.variables {
                effective_vars.insert(
                    k.clone(),
                    match v {
                        Value::String(s) => s.clone(),
                        other => other.to_string(),
                    },
                );
            }
            e.base_url.clone()
        } else {
            String::new()
        };

        let mut tests_data: Vec<Value> = Vec::new();
        if let Some(ref items) = proj.items {
            Self::flatten_items(items, proj.auth.as_ref(), &mut tests_data);
        } else if let Some(ref tests) = proj.tests {
            for t in tests {
                let mut test_val = t.clone();
                if let Some(ref auth) = proj.auth {
                    test_val["_inherited_auth"] = json!([auth]);
                }
                tests_data.push(test_val);
            }
        }

        let mut parsed_tests: Vec<EndpointTest> = Vec::new();
        for val in tests_data {
            let mut val_clean = val.clone();
            let inherited = val_clean.as_object_mut().and_then(|o| o.remove("_inherited_auth"));
            if let Ok(mut endpoint) = serde_json::from_value::<EndpointTest>(val_clean) {
                if let Some(Value::Array(auth_list)) = inherited {
                    endpoint.inherited_auth = auth_list;
                }
                parsed_tests.push(endpoint);
            }
        }

        let mut config = TestConfig::new(base_url, effective_vars, parsed_tests);
        config.cookie_scope = proj.id.clone();
        config
    }

    fn flatten_items(nodes: &[Value], project_auth: Option<&Value>, out: &mut Vec<Value>) {
        fn walk(nodes: &[Value], inherited: &[Value], out: &mut Vec<Value>) {
            for node in nodes {
                if let Some(obj) = node.as_object() {
                    let node_type = obj.get("type").and_then(|t| t.as_str()).unwrap_or("");
                    if node_type == "request" {
                        let mut item = node.clone();
                        item["_inherited_auth"] = json!(inherited);
                        out.push(item);
                    } else if node_type == "folder" || obj.contains_key("items") {
                        let mut next_inherited = inherited.to_vec();
                        if let Some(auth) = obj.get("auth") {
                            if !auth.is_null() {
                                next_inherited.push(auth.clone());
                            }
                        }
                        if let Some(items) = obj.get("items").and_then(|i| i.as_array()) {
                            walk(items, &next_inherited, out);
                        }
                    } else if let Some(tests) = obj.get("tests").and_then(|t| t.as_array()) {
                        for t in tests {
                            let mut item = t.clone();
                            item["_inherited_auth"] = json!(inherited);
                            out.push(item);
                        }
                    }
                }
            }
        }

        let init_inherited: Vec<Value> = project_auth.cloned().into_iter().collect();
        walk(nodes, &init_inherited, out);
    }

    pub fn save_active_project(&mut self) {
        let pid = match self.current_project_id {
            Some(ref id) => id.clone(),
            None => return,
        };

        let current_config_base = self.current_config.base_url.clone();
        let current_config_vars = self.current_config.variables.read().clone();
        let current_tests = self.current_config.tests.clone();

        if let Some(proj) = self.projects.iter_mut().find(|p| p.id == pid) {
            let active_env_id = proj.current_environment_id.clone();
            if let Some(ref env_id) = active_env_id {
                if let Some(env) = proj.environments.iter_mut().find(|e| e.id == *env_id) {
                    env.base_url = current_config_base;
                    // Only save non-global variables in the env
                    let mut env_vars = HashMap::new();
                    for (k, v) in current_config_vars {
                        if !self.global_variables.contains_key(&k) {
                            env_vars.insert(k, Value::String(v));
                        }
                    }
                    env.variables = env_vars;
                }
            }

            let new_tests_val: Vec<Value> = current_tests
                .iter()
                .filter_map(|t| serde_json::to_value(t).ok())
                .collect();

            if let Some(ref items) = proj.items {
                let reconciled = Self::reconcile_items(items, &new_tests_val);
                proj.items = Some(reconciled);
                proj.tests = None;
            } else {
                proj.tests = Some(new_tests_val);
            }
        }
    }

    fn reconcile_items(items: &[Value], tests: &[Value]) -> Vec<Value> {
        let mut by_id: HashMap<String, Value> = HashMap::new();
        for t in tests {
            if let Some(id) = t.get("id").and_then(|i| i.as_str()) {
                by_id.insert(id.to_string(), t.clone());
            }
        }

        let mut seen = HashSet::new();

        fn walk(nodes: &[Value], by_id: &HashMap<String, Value>, seen: &mut HashSet<String>) -> Vec<Value> {
            let mut result = Vec::new();
            for node in nodes {
                if let Some(obj) = node.as_object() {
                    let node_type = obj.get("type").and_then(|t| t.as_str()).unwrap_or("");
                    if node_type == "folder" {
                        let mut folder = node.clone();
                        let sub_items = obj.get("items").and_then(|i| i.as_array()).cloned().unwrap_or_default();
                        folder["items"] = Value::Array(walk(&sub_items, by_id, seen));
                        result.push(folder);
                    } else if let Some(id) = obj.get("id").and_then(|i| i.as_str()) {
                        if let Some(updated) = by_id.get(id) {
                            let mut req = updated.clone();
                            req["type"] = json!("request");
                            result.push(req);
                            seen.insert(id.to_string());
                        }
                    }
                }
            }
            result
        }

        let mut new_items = walk(items, &by_id, &mut seen);
        for t in tests {
            if let Some(id) = t.get("id").and_then(|i| i.as_str()) {
                if !seen.contains(id) {
                    let mut req = t.clone();
                    req["type"] = json!("request");
                    new_items.push(req);
                }
            }
        }
        new_items
    }

    pub fn save(&mut self) -> Result<(), String> {
        self.save_active_project();
        // Linked folders are the readable project source; write them before the cache.
        for project in &mut self.projects {
            crate::file_sync::sync_before_save(project);
        }

        let persisted = PersistedData {
            current_project_id: self.current_project_id.clone(),
            projects: self.projects.clone(),
            global_variables: self.global_variables.clone(),
        };

        let json_str = serde_json::to_string_pretty(&persisted)
            .map_err(|e| format!("Failed to serialize data: {}", e))?;

        if let Some(parent) = self.file_path.parent() {
            let _ = fs::create_dir_all(parent);
        }

        let tmp_path = self.file_path.with_extension("tmp");
        fs::write(&tmp_path, json_str)
            .map_err(|e| format!("Failed to write tmp file: {}", e))?;
        fs::rename(&tmp_path, &self.file_path)
            .map_err(|e| format!("Failed to rename tmp file: {}", e))?;

        Ok(())
    }

    pub fn get_endpoint(&self, id_or_name: &str) -> Option<EndpointTest> {
        let needle = id_or_name.trim();
        self.current_config
            .tests
            .iter()
            .find(|t| t.id == needle || t.name.eq_ignore_ascii_case(needle))
            .cloned()
    }

    pub fn list_endpoints(&self) -> Vec<EndpointTest> {
        self.current_config.tests.clone()
    }

    pub fn create_endpoint(&mut self, mut test: EndpointTest) -> Result<EndpointTest, String> {
        if test.id.is_empty() {
            test.id = format!("ep_{}", Uuid::new_v4().simple());
        }
        self.current_config.tests.push(test.clone());
        self.save()?;
        Ok(test)
    }

    pub fn update_endpoint(&mut self, id_or_name: &str, patch: Value) -> Result<EndpointTest, String> {
        let needle = id_or_name.trim();
        let idx = self
            .current_config
            .tests
            .iter()
            .position(|t| t.id == needle || t.name.eq_ignore_ascii_case(needle))
            .ok_or_else(|| format!("Endpoint '{}' not found", needle))?;

        let mut current_val = serde_json::to_value(&self.current_config.tests[idx])
            .map_err(|e| format!("Failed to serialize current endpoint: {}", e))?;

        if let (Some(dest), Some(src)) = (current_val.as_object_mut(), patch.as_object()) {
            for (k, v) in src {
                if k != "id" && !v.is_null() {
                    dest.insert(k.clone(), v.clone());
                }
            }
        }

        let updated: EndpointTest = serde_json::from_value(current_val)
            .map_err(|e| format!("Failed to parse updated endpoint: {}", e))?;

        self.current_config.tests[idx] = updated.clone();
        self.save()?;
        Ok(updated)
    }

    pub fn delete_endpoint(&mut self, id_or_name: &str) -> Result<String, String> {
        let needle = id_or_name.trim();
        let before_len = self.current_config.tests.len();
        self.current_config
            .tests
            .retain(|t| t.id != needle && !t.name.eq_ignore_ascii_case(needle));
        if self.current_config.tests.len() == before_len {
            return Err(format!("Endpoint '{}' not found", needle));
        }
        self.save()?;
        Ok(format!("Deleted endpoint '{}'", needle))
    }

    /// Active project's tree; legacy flat projects are presented as a flat list of requests.
    pub fn get_collection(&mut self) -> Vec<Value> {
        self.save_active_project();
        let Some(proj) = self.get_active_project() else { return Vec::new() };
        if let Some(items) = &proj.items {
            return items.clone();
        }
        proj.tests.clone().unwrap_or_default().into_iter().map(|mut t| { t["type"] = json!("request"); t }).collect()
    }

    pub fn set_collection(&mut self, items: Vec<Value>) -> Result<(), String> {
        // Flush in-memory endpoint edits into the tree before replacing it.
        self.save_active_project();
        let proj = self.get_active_project_mut().ok_or("No active project")?;
        proj.items = Some(items);
        proj.tests = None;
        self.sync_current_config();
        self.save()
    }

    pub fn duplicate_endpoint(&mut self, id_or_name: &str) -> Result<EndpointTest, String> {
        let orig = self.get_endpoint(id_or_name)
            .ok_or_else(|| format!("Endpoint '{}' not found", id_or_name))?;
        let mut copy = orig;
        copy.id = format!("ep_{}", Uuid::new_v4().simple());
        copy.name = format!("{} (copy)", copy.name);
        self.current_config.tests.push(copy.clone());
        self.save()?;
        Ok(copy)
    }

    pub fn set_variable(&mut self, name: &str, value: &str) -> Result<(), String> {
        self.current_config
            .variables
            .write()
            .insert(name.to_string(), value.to_string());
        self.save()
    }

    pub fn save_extracted_variables(&mut self, vars: HashMap<String, String>) -> Result<(), String> {
        {
            let mut vlock = self.current_config.variables.write();
            for (k, v) in vars {
                vlock.insert(k, v);
            }
        }
        self.save()
    }

    /// Stores values a run extracted in that run's own environment, and in the live
    /// config when that environment is the one on screen. Does not write to disk.
    pub fn apply_extracted(&mut self, project_id: &str, environment_id: Option<&str>, values: &HashMap<String, String>) {
        let is_live = self.get_active_project().is_some_and(|p| {
            p.id == project_id && Self::get_active_env(p).map(|e| e.id.as_str()) == environment_id
        });
        if is_live {
            self.current_config.variables.write().extend(values.iter().map(|(k, v)| (k.clone(), v.clone())));
        }
        let Some(env) = self
            .projects
            .iter_mut()
            .find(|p| p.id == project_id)
            .and_then(|p| p.environments.iter_mut().find(|e| Some(e.id.as_str()) == environment_id))
        else {
            return;
        };
        for (name, value) in values {
            // Same rule as save_active_project: globals never leak into an environment.
            if !self.global_variables.contains_key(name) {
                env.variables.insert(name.clone(), Value::String(value.clone()));
            }
        }
    }

    pub fn list_projects(&mut self) -> Vec<Value> {
        self.save_active_project();
        self.projects
            .iter()
            .map(|p| {
                let active_env = Self::get_active_env(p);
                let base_url = active_env.map(|e| e.base_url.clone()).unwrap_or_default();
                let env_name = active_env.map(|e| e.name.clone()).unwrap_or_else(|| "Default".into());
                let count = if let Some(ref items) = p.items {
                    let mut c = 0;
                    fn count_items(nodes: &[Value], c: &mut usize) {
                        for n in nodes {
                            if n.get("type").and_then(|t| t.as_str()) == Some("request") {
                                *c += 1;
                            } else if let Some(sub) = n.get("items").and_then(|i| i.as_array()) {
                                count_items(sub, c);
                            } else if let Some(sub) = n.get("tests").and_then(|i| i.as_array()) {
                                *c += sub.len();
                            }
                        }
                    }
                    count_items(items, &mut c);
                    c
                } else if let Some(ref tests) = p.tests {
                    tests.len()
                } else {
                    0
                };

                json!({
                    "id": p.id,
                    "name": p.name,
                    "is_active": Some(&p.id) == self.current_project_id.as_ref(),
                    "base_url": base_url,
                    "environment": env_name,
                    "endpoints_count": count,
                })
            })
            .collect()
    }

    pub fn switch_project(&mut self, id_or_name: &str) -> Result<Value, String> {
        let needle = id_or_name.trim();
        let target_id = {
            let found = self.projects.iter().find(|p| {
                p.id == needle || p.name.eq_ignore_ascii_case(needle)
            });
            match found {
                Some(p) => p.id.clone(),
                None => return Err(format!("Project '{}' not found", needle)),
            }
        };

        self.save_active_project();
        self.current_project_id = Some(target_id.clone());
        self.sync_current_config();
        self.save()?;

        let proj = self.projects.iter().find(|p| p.id == target_id).unwrap();
        let active_env = Self::get_active_env(proj);
        let base_url = active_env.map(|e| e.base_url.clone()).unwrap_or_default();
        let name = proj.name.clone();
        let endpoints_count = self.current_config.tests.len();

        Ok(json!({
            "status": "switched",
            "id": target_id,
            "name": name,
            "base_url": base_url,
            "endpoints_count": endpoints_count,
        }))
    }

    pub fn create_project(&mut self, name: &str, base_url: &str) -> Result<Value, String> {
        let name_str = if name.trim().is_empty() {
            format!("Project {}", self.projects.len() + 1)
        } else {
            name.trim().to_string()
        };

        let pid = Uuid::new_v4().to_string();
        let env_id = Uuid::new_v4().to_string();

        let new_env = Environment {
            id: env_id.clone(),
            name: "Default".to_string(),
            base_url: base_url.trim().to_string(),
            variables: HashMap::new(),
        };

        let new_p = Project {
            id: pid.clone(),
            name: name_str.clone(),
            template_id: None,
            environments: vec![new_env],
            current_environment_id: Some(env_id),
            notifications: None,
            shared_origin: None,
            file_sync: None,
            items: Some(Vec::new()),
            tests: None,
            auth: None,
        };

        self.save_active_project();
        self.projects.push(new_p);
        self.current_project_id = Some(pid.clone());
        self.sync_current_config();
        self.save()?;

        Ok(json!({
            "status": "created",
            "id": pid,
            "name": name_str,
            "base_url": base_url,
            "endpoints_count": 0,
        }))
    }
}

pub struct ServerWorkspace(pub std::sync::Arc<parking_lot::RwLock<Store>>);

impl beacon_agent::WorkspaceOps for ServerWorkspace {
    fn get_config(&self) -> TestConfig {
        self.0.read().current_config.clone()
    }
    fn get_endpoint(&self, id_or_name: &str) -> Option<EndpointTest> {
        self.0.read().get_endpoint(id_or_name)
    }
    fn list_endpoints(&self) -> Vec<EndpointTest> {
        self.0.read().list_endpoints()
    }
    fn create_endpoint(&self, test: EndpointTest) -> Result<EndpointTest, String> {
        self.0.write().create_endpoint(test)
    }
    fn update_endpoint(&self, id_or_name: &str, patch: Value) -> Result<EndpointTest, String> {
        self.0.write().update_endpoint(id_or_name, patch)
    }
    fn delete_endpoint(&self, id_or_name: &str) -> Result<String, String> {
        self.0.write().delete_endpoint(id_or_name)
    }
    fn duplicate_endpoint(&self, id_or_name: &str) -> Result<EndpointTest, String> {
        self.0.write().duplicate_endpoint(id_or_name)
    }
    fn set_variable(&self, name: &str, value: &str) -> Result<(), String> {
        self.0.write().set_variable(name, value)
    }
    fn save_extracted_variables(&self, vars: HashMap<String, String>) -> Result<(), String> {
        self.0.write().save_extracted_variables(vars)
    }
    fn list_projects(&self) -> Vec<Value> {
        self.0.write().list_projects()
    }
    fn switch_project(&self, id_or_name: &str) -> Result<Value, String> {
        self.0.write().switch_project(id_or_name)
    }
    fn create_project(&self, name: &str, base_url: &str) -> Result<Value, String> {
        self.0.write().create_project(name, base_url)
    }
    fn get_collection(&self) -> Vec<Value> {
        self.0.write().get_collection()
    }
    fn set_collection(&self, items: Vec<Value>) -> Result<(), String> {
        self.0.write().set_collection(items)
    }
    fn analyze_code<'a>(&'a self, source: &'a str, branch: Option<&'a str>) -> futures::future::BoxFuture<'a, Result<Value, String>> {
        Box::pin(async move {
            let dir = self.data_dir();
            let r = crate::github::analyze_source(&dir, source, branch).await?;
            // Cap the list so a huge repo doesn't flood the model's context.
            const SHOWN: usize = 150;
            let endpoints: Vec<Value> = r.endpoints.iter().take(SHOWN).map(|e| json!({
                "method": e.method, "path": e.path, "name": e.name, "folder": e.folder,
                "source_file": e.source_file, "description": e.description,
            })).collect();
            Ok(json!({
                "source": source,
                "source_type": r.source_type,
                "branch": r.branch,
                "suggested_project_name": r.suggested_name,
                "default_base_url": r.default_base_url,
                "frameworks": r.frameworks,
                "auth": r.auth_summary,
                "summary": r.summary_markdown,
                "spec_files": r.spec_files,
                "files_scanned": r.files_scanned,
                "folders": r.folders,
                "endpoints_found": r.endpoints.len(),
                "endpoints": endpoints,
                "endpoints_truncated": r.endpoints.len() > SHOWN,
                "next": "Review the endpoints, then call beacon_import_code with the same source.",
            }))
        })
    }
    fn import_code(&self, source: &str, project_name: &str, base_url: &str, into_active: bool, endpoints: Option<Vec<Value>>) -> Result<Value, String> {
        let analysis = crate::github::cached_analysis(source);
        let detected = match (&endpoints, &analysis) {
            (Some(list), _) => list
                .iter()
                .enumerate()
                .map(|(i, v)| {
                    let mut v = v.clone();
                    // Agents send sample_body as JSON; the endpoint model stores it as text.
                    if let Some(body) = v.get("sample_body").filter(|b| !b.is_string() && !b.is_null()) {
                        v["sample_body"] = json!(body.to_string());
                    }
                    let path = v.get("path").and_then(|p| p.as_str()).unwrap_or("/").to_string();
                    let method = v.get("method").and_then(|m| m.as_str()).unwrap_or("GET").to_uppercase();
                    v["id"] = json!(format!("agent-{i}"));
                    v["method"] = json!(method);
                    if v.get("name").and_then(|n| n.as_str()).map_or(true, |n| n.trim().is_empty()) {
                        v["name"] = json!(format!("{method} {path}"));
                    }
                    for k in ["folder", "source_file"] {
                        if !v.get(k).is_some_and(|f| f.is_string()) { v[k] = json!(""); }
                    }
                    serde_json::from_value::<crate::github::DiscoveredEndpoint>(v).map_err(|e| format!("Invalid endpoint #{}: {e}", i + 1))
                })
                .collect::<Result<Vec<_>, _>>()?,
            (None, Some(a)) => a.endpoints.clone(),
            (None, None) => return Err("Analyze this source first with beacon_analyze_code, or pass 'endpoints'.".into()),
        };
        let name = if !project_name.trim().is_empty() { project_name.to_string() } else { analysis.as_ref().map(|a| a.suggested_name.clone()).unwrap_or_default() };
        let base = if !base_url.trim().is_empty() { base_url.to_string() } else { analysis.as_ref().map(|a| a.default_base_url.clone()).unwrap_or_default() };
        let selected: Vec<&crate::github::DiscoveredEndpoint> = detected.iter().collect();

        let mut store = self.0.write();
        let target = if into_active {
            Some(store.current_project_id.clone().ok_or("No active project")?)
        } else {
            None
        };
        let project_id = crate::github::add_endpoints_to_project(&mut store, &name, &base, target.as_deref(), &selected)?;
        let project_name = store.projects.iter().find(|p| p.id == project_id).map(|p| p.name.clone()).unwrap_or(name);
        Ok(json!({
            "status": if into_active { "added_to_active_project" } else { "project_created" },
            "project_id": project_id,
            "project_name": project_name,
            "endpoints_added": selected.len(),
            "base_url": base,
        }))
    }
}

impl ServerWorkspace {
    fn data_dir(&self) -> PathBuf {
        self.0.read().file_path.parent().map(PathBuf::from).unwrap_or_else(|| PathBuf::from("config"))
    }
}

/// Full server workspace giving Beacon AI Copilot direct access to Projects/Endpoints,
/// the `beacon-sec` Security Audit engine, and the `beacon-proxy` Capture Proxy.
pub struct FullServerWorkspace {
    pub inner: ServerWorkspace,
    pub sec: beacon_sec::SecState,
    pub proxy: beacon_proxy::ProxyState,
}

impl beacon_agent::WorkspaceOps for FullServerWorkspace {
    fn get_config(&self) -> TestConfig { self.inner.get_config() }
    fn get_endpoint(&self, id_or_name: &str) -> Option<EndpointTest> { self.inner.get_endpoint(id_or_name) }
    fn list_endpoints(&self) -> Vec<EndpointTest> { self.inner.list_endpoints() }
    fn create_endpoint(&self, test: EndpointTest) -> Result<EndpointTest, String> { self.inner.create_endpoint(test) }
    fn update_endpoint(&self, id_or_name: &str, patch: Value) -> Result<EndpointTest, String> { self.inner.update_endpoint(id_or_name, patch) }
    fn delete_endpoint(&self, id_or_name: &str) -> Result<String, String> { self.inner.delete_endpoint(id_or_name) }
    fn duplicate_endpoint(&self, id_or_name: &str) -> Result<EndpointTest, String> { self.inner.duplicate_endpoint(id_or_name) }
    fn set_variable(&self, name: &str, value: &str) -> Result<(), String> { self.inner.set_variable(name, value) }
    fn save_extracted_variables(&self, vars: HashMap<String, String>) -> Result<(), String> { self.inner.save_extracted_variables(vars) }
    fn list_projects(&self) -> Vec<Value> { self.inner.list_projects() }
    fn switch_project(&self, id_or_name: &str) -> Result<Value, String> { self.inner.switch_project(id_or_name) }
    fn create_project(&self, name: &str, base_url: &str) -> Result<Value, String> { self.inner.create_project(name, base_url) }
    fn get_collection(&self) -> Vec<Value> { self.inner.get_collection() }
    fn set_collection(&self, items: Vec<Value>) -> Result<(), String> { self.inner.set_collection(items) }
    fn analyze_code<'a>(&'a self, source: &'a str, branch: Option<&'a str>) -> futures::future::BoxFuture<'a, Result<Value, String>> {
        self.inner.analyze_code(source, branch)
    }
    fn import_code(&self, source: &str, project_name: &str, base_url: &str, into_active: bool, endpoints: Option<Vec<Value>>) -> Result<Value, String> {
        self.inner.import_code(source, project_name, base_url, into_active, endpoints)
    }

    fn sec_start_audit<'a>(&'a self, args: Value) -> futures::future::BoxFuture<'a, Result<Value, String>> {
        Box::pin(async move {
            let target_url = args
                .get("target_url")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .unwrap_or_else(|| self.inner.get_config().base_url);
            if target_url.is_empty() {
                return Err("No target_url provided and active project has no base_url".into());
            }
            let goal = args
                .get("goal")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("Audit security headers, CORS policy, and exposed endpoints")
                .to_string();
            let mut scope = beacon_sec::guard::TargetScope::default();
            if let Some(arr) = args.get("allowed_hosts").and_then(|v| v.as_array()) {
                scope.allowed_hosts = arr
                    .iter()
                    .filter_map(|x| x.as_str().map(str::to_string))
                    .collect();
            }
            if let Some(cm) = args.get("confirm_mutations").and_then(|v| v.as_bool()) {
                scope.confirm_mutations = cm;
            }
            if let Some(bp) = args.get("block_private_ips").and_then(|v| v.as_bool()) {
                scope.block_private_ips = bp;
            }

            let task = self.sec.store.create_task(&target_url, &goal, &target_url, scope.clone())?;
            let st = std::sync::Arc::clone(&self.sec.store);
            let ev = self.sec.evidence.clone();
            let gw = self.sec.gateway.clone();
            let tid = task.id.clone();
            let url_c = task.target_url.clone();
            let goal_c = task.goal.clone();
            let cancel_flag = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
            self.sec
                .cancel_flags
                .lock()
                .insert(tid.clone(), std::sync::Arc::clone(&cancel_flag));
            let flags_map = std::sync::Arc::clone(&self.sec.cancel_flags);
            let tid_cleanup = tid.clone();
            tokio::spawn(async move {
                beacon_sec::orchestrator::run_security_task(st, ev, gw, tid, url_c, goal_c, scope, cancel_flag).await;
                flags_map.lock().remove(&tid_cleanup);
            });

            Ok(json!({
                "status": "started",
                "task": task,
                "hint": "Call beacon_security_status or beacon_security_findings with this task_id to check results."
            }))
        })
    }

    fn sec_get_status(&self, task_id: Option<&str>) -> Result<Value, String> {
        let pending_approvals = self.sec.store.list_approvals(task_id, Some("pending"))?;
        if let Some(tid) = task_id {
            let task = self
                .sec
                .store
                .get_task(tid)?
                .ok_or_else(|| format!("Security task '{tid}' not found"))?;
            let (assets, explorations, anchors) = self.sec.store.task_graph(tid)?;
            let audit = self.sec.store.list_audit_log(tid)?;
            Ok(json!({
                "task": task,
                "assets_count": assets.len(),
                "assets": assets.into_iter().take(40).collect::<Vec<_>>(),
                "explorations": explorations.into_iter().take(40).collect::<Vec<_>>(),
                "anchors_count": anchors.len(),
                "audit_log": audit.into_iter().take(30).collect::<Vec<_>>(),
                "pending_approvals": pending_approvals,
            }))
        } else {
            let tasks = self.sec.store.list_tasks()?;
            Ok(json!({
                "tasks": tasks.into_iter().take(20).collect::<Vec<_>>(),
                "pending_approvals": pending_approvals,
            }))
        }
    }

    fn sec_list_findings(&self, task_id: Option<&str>, severity: Option<&str>) -> Result<Value, String> {
        let mut items = self.sec.store.list_findings(task_id)?;
        if let Some(sev) = severity {
            items.retain(|f| f.severity.eq_ignore_ascii_case(sev));
        }
        Ok(json!({
            "count": items.len(),
            "findings": items.into_iter().take(40).collect::<Vec<_>>(),
        }))
    }

    fn proxy_get_status(&self, query: Option<&str>, limit: usize) -> Result<Value, String> {
        let (running, addr, mitm) = self.proxy.controller.status();
        let (s5_run, s5_addr, s5_conns) = self.proxy.socks5.status();
        let exchanges = if let Some(q) = query {
            self.proxy.store.search_bodies(q, limit.clamp(1, 100))?
        } else {
            self.proxy.store.list_exchanges(None, None, None, limit.clamp(1, 100))?
        };
        let rules = self.proxy.store.list_rules()?;
        Ok(json!({
            "http_proxy": { "running": running, "addr": addr, "mitm_enabled": mitm },
            "socks5_proxy": { "running": s5_run, "addr": s5_addr, "connections": s5_conns },
            "rules_count": rules.len(),
            "rules": rules,
            "exchanges_count": exchanges.len(),
            "exchanges": exchanges,
        }))
    }

    fn proxy_control<'a>(&'a self, action: &'a str, port: u16, mitm: bool) -> futures::future::BoxFuture<'a, Result<Value, String>> {
        Box::pin(async move {
            if action == "stop" {
                let stopped = self.proxy.controller.stop();
                Ok(json!({ "running": false, "stopped": stopped }))
            } else {
                let addr = self.proxy.controller.start(port, mitm, false).await?;
                Ok(json!({ "running": true, "addr": addr, "mitm_enabled": mitm }))
            }
        })
    }

    fn proxy_add_rule(&self, args: Value) -> Result<Value, String> {
        let name = args.get("name").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
        let phase = match args.get("phase").and_then(|v| v.as_str()).unwrap_or("request") {
            "response" => beacon_proxy::rewrite::Phase::Response,
            _ => beacon_proxy::rewrite::Phase::Request,
        };
        let host = args.get("host").and_then(|v| v.as_str()).unwrap_or("").trim().to_string();
        let action_type = args.get("action_type").and_then(|v| v.as_str()).unwrap_or("set_header").to_string();
        let header_name = args.get("header_name").and_then(|v| v.as_str()).unwrap_or("").to_string();
        let value = args.get("value").and_then(|v| v.as_str()).unwrap_or("").to_string();

        let rule = beacon_proxy::rewrite::RewriteRule {
            id: 0,
            name,
            enabled: true,
            phase,
            priority: 10,
            matchers: beacon_proxy::rewrite::Matchers {
                host,
                ..Default::default()
            },
            actions: vec![beacon_proxy::rewrite::Action {
                action_type,
                name: header_name,
                regex: String::new(),
                value,
                sensitive: false,
            }],
            note: "Created by Beacon AI Copilot".into(),
        };
        beacon_proxy::rewrite::validate_rule(&rule)?;
        let saved = self.proxy.store.save_rule(rule)?;
        Ok(json!({ "status": "created", "rule": saved }))
    }
}
