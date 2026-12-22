pub mod importer;
pub mod notify;
pub mod oauth_flow;
pub mod sends;
pub mod monitor;
pub mod history;
pub mod file_sync;
pub mod git;
pub mod github;
pub mod routes;
pub mod run_scope;
pub mod sharing;
pub mod state;
pub mod store;

use axum::{
    routing::{get, patch, post, put},
    Router,
};
use state::AppState;
use tower_http::cors::CorsLayer;
use tower_http::trace::TraceLayer;

use std::sync::Arc;

pub fn app_router(state: AppState) -> Router {
    let cors = CorsLayer::permissive();
    let gw_router = beacon_gateway::gateway_router(state.gateway.clone());

    let data_dir = {
        let s = state.store.read();
        s.file_path
            .parent()
            .unwrap_or(std::path::Path::new("config"))
            .to_path_buf()
    };
    let sec_state = beacon_sec::SecState::new(&data_dir, state.gateway.clone())
        .expect("Failed to initialize beacon-sec store");
    let sec_router = beacon_sec::sec_router(sec_state.clone());

    let proxy_state = beacon_proxy::ProxyState::new(&data_dir)
        .expect("Failed to initialize beacon-proxy store");
    let proxy_router = beacon_proxy::proxy_router(proxy_state.clone());

    let agent_state = beacon_agent::AgentState {
        orchestrator: Arc::new(beacon_agent::AgentOrchestrator::new(state.gateway.clone())),
        workspace: Arc::new(store::FullServerWorkspace {
            inner: store::ServerWorkspace(Arc::clone(&state.store)),
            sec: sec_state,
            proxy: proxy_state,
        }),
    };
    let agent_router = beacon_agent::agent_router(agent_state);

    let app = Router::new()
        .route("/system/info", get(routes::system::system_info))
        .route("/monitor/status", get(routes::system::monitor_status))
        .route(
            "/config",
            get(routes::config::get_config).post(routes::config::save_config),
        )
        .route(
            "/tests",
            get(routes::tests::get_tests).post(routes::tests::add_test),
        )
        .route(
            "/tests/:id",
            put(routes::tests::update_test).delete(routes::tests::delete_test),
        )
        .route(
            "/tests/:id/duplicate",
            post(routes::tests::duplicate_test),
        )
        .route(
            "/projects",
            get(routes::projects::list_projects).post(routes::projects::create_project),
        )
        .route(
            "/projects/:id",
            put(routes::projects::update_project).delete(routes::portable::delete_project),
        )
        .route("/projects/:id/export", get(routes::portable::export_project))
        .route("/projects/template", get(routes::portable::project_template))
        .route("/projects/import", post(routes::portable::import_project))
        .route("/projects/import/preview", post(routes::portable::preview_import))
        .route("/projects/:id/notifications/test", post(routes::portable::test_notification))
        .route("/global", put(routes::portable::update_global))
        .route("/datasets/preview", post(routes::portable::preview_dataset))
        .route("/graphql/introspect", post(routes::portable::graphql_introspect))
        .route("/projects/reorder", put(routes::projects::reorder_projects))
        .route(
            "/projects/:id/switch",
            post(routes::projects::switch_project),
        )
        .route(
            "/projects/samples/jsonplaceholder",
            post(routes::projects::sample_jsonplaceholder),
        )
        .route("/projects/:id/git", get(routes::git_sync::git_status))
        .route("/projects/:id/git/branches", get(routes::git_sync::git_branches).post(routes::git_sync::git_create_branch))
        .route("/projects/:id/git/diff", get(routes::git_sync::git_diff))
        .route("/projects/:id/git/commit", post(routes::git_sync::git_commit))
        .route("/projects/:id/git/compare", post(routes::git_sync::git_compare))
        .route("/projects/:id/git/fetch", post(routes::git_sync::git_fetch))
        .route("/projects/:id/git/init", post(routes::git_sync::git_init))
        .route("/projects/:id/git/pull", post(routes::git_sync::git_pull))
        .route("/projects/:id/git/push", post(routes::git_sync::git_push))
        .route("/projects/:id/git/switch", post(routes::git_sync::git_switch))
        .route("/projects/:id/git/remote", put(routes::git_sync::git_set_remote))
        .route("/projects/:id/file-sync", get(routes::git_sync::file_sync_status).delete(routes::git_sync::file_sync_unlink))
        .route("/projects/:id/file-sync/link", post(routes::git_sync::file_sync_link))
        .route("/projects/:id/file-sync/reload", post(routes::git_sync::file_sync_reload))
        .route("/projects/file-sync/clone", post(routes::git_sync::file_sync_clone))
        .route("/projects/file-sync/import-candidate", post(routes::git_sync::file_sync_import_candidate))
        .route("/projects/file-sync/initialize", post(routes::git_sync::file_sync_initialize))
        .route("/projects/file-sync/open", post(routes::git_sync::file_sync_open))
        .route(
            "/projects/:id/environments",
            post(routes::environments::create_environment),
        )
        .route(
            "/projects/:id/environments/:env_id/switch",
            post(routes::environments::switch_environment),
        )
        .route(
            "/projects/:id/environments/:env_id/variables/:name",
            put(routes::environments::capture_variable),
        )
        .route("/send", post(routes::runs::send_single))
        .route("/sends", get(routes::sends::list_sends))
        .route("/oauth/start", post(routes::oauth::oauth_start))
        .route("/oauth/finish/:id", post(routes::oauth::oauth_finish))
        .route(
            "/mock/projects/:project_id",
            get(routes::mock::mock_hit).post(routes::mock::mock_hit).put(routes::mock::mock_hit).patch(routes::mock::mock_hit).delete(routes::mock::mock_hit),
        )
        .route(
            "/mock/projects/:project_id/",
            get(routes::mock::mock_hit).post(routes::mock::mock_hit).put(routes::mock::mock_hit).patch(routes::mock::mock_hit).delete(routes::mock::mock_hit),
        )
        .route(
            "/mock/projects/:project_id/*path",
            get(routes::mock::mock_hit).post(routes::mock::mock_hit).put(routes::mock::mock_hit).patch(routes::mock::mock_hit).delete(routes::mock::mock_hit),
        )
        .route("/run", post(routes::runs::start_run))
        .route("/status/:run_id", get(routes::runs::get_status))
        .route("/stop/:run_id", post(routes::runs::stop_run))
        .route("/proxy", post(routes::runs::proxy_request))
        .route("/scenario", post(routes::scenario::run_scenario))
        .route("/scenario/start", post(routes::scenario::start_scenario))
        .route("/history", get(routes::history::list_history))
        .route("/history/health", get(routes::history::history_health))
        .route("/history/rebuild", post(routes::history::rebuild_history))
        .route("/history/compare", post(routes::history::compare_history))
        .route("/history/groups", post(routes::history::create_history_group))
        .route(
            "/history/:id",
            get(routes::history::get_history)
                .patch(routes::history::update_history)
                .delete(routes::history::delete_history),
        )
        .route("/history/:id/finish", post(routes::history::finish_history_group))
        .route("/history/:id/export", get(routes::history::export_history))
        .route("/history/:id/report", get(routes::history::history_report))
        .route("/sharing/projects/:id", get(routes::sharing::sharing_status))
        .route("/sharing/projects/:id/revisions", get(routes::sharing::project_revisions))
        .route("/sharing/projects/:id/watch", get(routes::sharing::watch_shared_project))
        .route("/sharing/projects/:id/enable", post(routes::sharing::enable_sharing))
        .route("/sharing/projects/:id/disable", post(routes::sharing::disable_sharing))
        .route("/sharing/projects/:id/pairing-code", post(routes::sharing::refresh_pairing_code))
        .route("/sharing/projects/:id/requests/:request_id/decision", post(routes::sharing::decide_pairing))
        .route("/sharing/projects/:id/sync", post(routes::sharing::sync_shared_project))
        .route("/sharing/projects/:id/conflict/:conflict_id", post(routes::sharing::resolve_shared_project_conflict))
        .route("/sharing/projects/:id/leave", post(routes::sharing::leave_shared_project))
        .route("/sharing/projects/:id/duplicate-private", post(routes::sharing::duplicate_shared_project))
        .route("/sharing/projects/:id/members/:member_id", patch(routes::sharing::update_member).delete(routes::sharing::remove_member))
        .route("/sharing/join", post(routes::sharing::join_local_project))
        .route("/sharing/join/status", post(routes::sharing::joined_project_status))
        .route("/github/status", get(routes::github::status))
        .route("/github/connect", post(routes::github::connect))
        .route("/github/disconnect", post(routes::github::disconnect))
        .route("/github/repos", get(routes::github::repos))
        .route("/github/summarize", post(routes::github::summarize_repo))
        .route("/github/generate-collection", post(routes::github::generate_collection))
        .route("/projects/summarize-code", post(routes::github::summarize_code))
        .route("/ws", get(routes::ws::ws_handler))
        .with_state(state);

    app.merge(gw_router)
        .merge(agent_router)
        .merge(sec_router)
        .merge(proxy_router)
        .layer(cors)
        .layer(TraceLayer::new_for_http())
}

pub async fn run_server() -> Result<(), Box<dyn std::error::Error>> {
    use std::env;
    use std::net::SocketAddr;
    use tracing_subscriber::{layer::SubscriberExt, util::SubscriberInitExt};

    let _ = tracing_subscriber::registry()
        .with(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "beacon_server=info,tower_http=info".into()),
        )
        .with(tracing_subscriber::fmt::layer())
        .try_init();

    let mut port: u16 = env::var("PORT")
        .or_else(|_| env::var("BEACON_PORT"))
        .or_else(|_| env::var("BACKEND_PORT"))
        .ok()
        .and_then(|p| p.parse().ok())
        .unwrap_or(8000);

    let args: Vec<String> = env::args().collect();
    for i in 0..args.len() {
        if (args[i] == "--port" || args[i] == "-p") && i + 1 < args.len() {
            if let Ok(parsed) = args[i + 1].parse::<u16>() {
                port = parsed;
            }
        }
    }

    let state = AppState::new();
    state.monitor.spawn(state.clone());
    let app = app_router(state);

    let addr = SocketAddr::from(([0, 0, 0, 0], port));
    println!("\x1b[94m[BEACON RUST BACKEND]\x1b[0m \x1b[1mStarting Axum + Tokio...\x1b[0m");
    println!("\x1b[94m[BEACON RUST BACKEND]\x1b[0m → http://localhost:{}", port);

    let listener = tokio::net::TcpListener::bind(addr).await?;
    axum::serve(listener, app).await?;

    Ok(())
}
