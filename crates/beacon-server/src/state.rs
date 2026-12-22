use crate::history::History;
use crate::sharing::SharingService;
use crate::store::Store;
use beacon_gateway::{GatewayEngine, GatewayStore};
use parking_lot::RwLock;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use tokio::sync::broadcast;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RunStatusResponse {
    pub status: String,
    pub stats: Value,
    pub logs: Vec<String>,
    pub responses: Vec<Value>,
    pub progress: Value,
    pub scenario_steps: Vec<Value>,
    pub recent_events: Vec<Value>,
    pub failure: Option<Value>,
}

pub struct ActiveRun {
    pub id: String,
    pub test_id: String,
    pub project_id: String,
    pub status: Arc<RwLock<String>>,
    pub stop_flag: Arc<AtomicBool>,
    pub stats: Arc<RwLock<Value>>,
    pub logs: Arc<RwLock<Vec<String>>>,
    pub responses: Arc<RwLock<Vec<Value>>>,
    pub progress: Arc<RwLock<Value>>,
    pub scenario_steps: Arc<RwLock<Vec<Value>>>,
    pub recent_events: Arc<RwLock<Vec<Value>>>,
    pub failure: Arc<RwLock<Option<Value>>>,
    pub result: Arc<RwLock<Option<Value>>>,
}

impl ActiveRun {
    pub fn new(id: String, test_id: String, project_id: String) -> Self {
        Self {
            id,
            test_id,
            project_id,
            status: Arc::new(RwLock::new("running".into())),
            stop_flag: Arc::new(AtomicBool::new(false)),
            stats: Arc::new(RwLock::new(json!({
                "attempts": 0,
                "success": 0,
                "rate_limited": 0,
                "errors": 0,
            }))),
            logs: Arc::new(RwLock::new(Vec::new())),
            responses: Arc::new(RwLock::new(Vec::new())),
            progress: Arc::new(RwLock::new(json!({}))),
            scenario_steps: Arc::new(RwLock::new(Vec::new())),
            recent_events: Arc::new(RwLock::new(Vec::new())),
            failure: Arc::new(RwLock::new(None)),
            result: Arc::new(RwLock::new(None)),
        }
    }

    pub fn stop(&self) {
        self.stop_flag.store(true, Ordering::Relaxed);
        *self.status.write() = "stopping".into();
    }
}

#[derive(Clone)]
pub struct AppState {
    pub store: Arc<RwLock<Store>>,
    pub runs: Arc<RwLock<HashMap<String, Arc<ActiveRun>>>>,
    pub ws_broadcast: broadcast::Sender<Value>,
    pub gateway: GatewayEngine,
    pub history: Arc<History>,
    pub sharing: Arc<SharingService>,
    pub monitor: Arc<crate::monitor::Monitor>,
}

impl AppState {
    pub fn new() -> Self {
        Self::with_store(Store::new())
    }

    /// Keeps all data in `data_dir`, regardless of `BEACON_DATA_DIR`.
    pub fn open(data_dir: impl AsRef<Path>) -> Self {
        Self::with_store(Store::open(data_dir))
    }

    fn with_store(store: Store) -> Self {
        let (tx, _) = broadcast::channel(500);
        let data_dir = store.file_path.parent().unwrap_or(Path::new("config"));
        let gw_store = GatewayStore::new(data_dir).unwrap_or_else(|_| GatewayStore::new("config").unwrap());
        let gateway = GatewayEngine::new(gw_store);
        let history = Arc::new(History::open(data_dir.join("history.db")));
        let sharing = Arc::new(SharingService::new(data_dir));
        beacon_core::cookies::set_store_path(data_dir.join("cookies.json"));
        crate::sends::set_path(data_dir.join("sends.json"));

        Self {
            store: Arc::new(RwLock::new(store)),
            runs: Arc::new(RwLock::new(HashMap::new())),
            ws_broadcast: tx,
            gateway,
            history,
            sharing,
            monitor: Arc::default(),
        }
    }

    pub fn broadcast_ws(&self, msg: Value) {
        let _ = self.ws_broadcast.send(msg);
    }
}
