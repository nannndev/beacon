//! High-concurrency execution engine for Beacon test runs.

use crate::assertions::{evaluate_assertions, AssertionResult, ExecutionResponseContext};
use crate::extractors::ResponseExtractor;
use crate::metrics::{MetricsSnapshot, RunMetrics};
use crate::models::{EndpointTest, TestConfig};
use crate::templating::TemplateResolver;
use crate::transport::{resolve_target, HttpExecutionResult, HttpTransport};
use crate::ws::{ws_url, WsConnection, WsError, WsExchange};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::mpsc;
use tokio::time::sleep;

/// Fuzz value generators keyed by `fuzz_types` (string, number, email, sql, xss, empty, long).
const SQL_PAYLOADS: [&str; 4] = ["' OR 1=1--", "'; DROP TABLE users;--", "1' OR '1'='1", "admin'--"];
const XSS_PAYLOADS: [&str; 4] = [
    "<script>alert(1)</script>",
    "javascript:alert(1)",
    "<img src=x onerror=alert(1)>",
    "'\"<svg/onload=alert(1)>",
];

pub fn fuzz_value(kind: &str, seq: usize) -> Value {
    use rand::Rng;
    let mut rng = rand::thread_rng();
    match kind {
        "number" => Value::from(rng.gen_range(0..100000)),
        "email" => Value::from(format!("fuzz{}@fuzz.test", rng.gen_range(100000..9999999))),
        "sql" => Value::from(SQL_PAYLOADS[seq % SQL_PAYLOADS.len()]),
        "xss" => Value::from(XSS_PAYLOADS[seq % XSS_PAYLOADS.len()]),
        "empty" => Value::from(""),
        "long" => Value::from("A".repeat(10000)),
        _ => {
            const CHARS: &[u8] = b"abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
            Value::from((0..8).map(|_| CHARS[rng.gen_range(0..CHARS.len())] as char).collect::<String>())
        }
    }
}

/// Cookies are shared between `http(s)://` and `ws(s)://` on the same host.
fn cookie_url(url: &str) -> String {
    match url.strip_prefix("wss://") {
        Some(rest) => format!("https://{rest}"),
        None => url.to_string(),
    }
}

fn note(slot: &mut Option<String>, msg: String) {
    *slot = Some(match slot.take() {
        Some(prev) => format!("{prev}\n{msg}"),
        None => msg,
    });
}

fn f64_of(p: &Value, key: &str, default: f64) -> f64 {
    p.get(key).and_then(|v| v.as_f64()).unwrap_or(default)
}
fn u64_of(p: &Value, key: &str, default: u64) -> u64 {
    p.get(key).and_then(|v| v.as_u64()).unwrap_or(default)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SingleExecutionOutput {
    pub endpoint_id: String,
    pub endpoint_name: String,
    pub status: u16,
    pub time_ms: f64,
    pub target_url: String,
    pub method: String,
    pub headers: HashMap<String, String>,
    pub body: String,
    pub json: Option<Value>,
    pub assertions: Vec<AssertionResult>,
    pub extracted: Vec<String>,
    pub rate_limited: bool,
    pub error: Option<String>,
    /// Set for WebSocket endpoints. A reply counts as status 200.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ws: Option<WsExchange>,
}

/// A request after OAuth, templating and the pre-request script. For WebSocket
/// endpoints the payload is the message.
struct Prepared {
    url: String,
    headers: HashMap<String, String>,
    payload: Value,
    script_vars: Vec<String>,
    script_error: Option<String>,
}

pub struct APITester {
    pub test: EndpointTest,
    pub config: TestConfig,
    pub concurrency: usize,
    pub delay_ms: u64,
    pub max_requests: u64,
    pub stop_flag: Arc<AtomicBool>,
    pub metrics: RunMetrics,
    pub transport: HttpTransport,
    pub templates: TemplateResolver,
}

impl APITester {
    pub fn new(
        test: EndpointTest,
        config: TestConfig,
        concurrency: usize,
        delay_ms: u64,
        max_requests: u64,
        stop_flag: Option<Arc<AtomicBool>>,
    ) -> Self {
        let templates = TemplateResolver::new(Arc::clone(&config.variables));
        Self {
            test,
            config,
            concurrency: concurrency.max(1),
            delay_ms,
            max_requests,
            stop_flag: stop_flag.unwrap_or_else(|| Arc::new(AtomicBool::new(false))),
            metrics: RunMetrics::new(),
            transport: HttpTransport::new(),
            templates,
        }
    }

    pub fn is_stopped(&self) -> bool {
        self.stop_flag.load(Ordering::Relaxed)
    }

    pub fn stop(&self) {
        self.stop_flag.store(true, Ordering::Relaxed);
    }

    /// Fetch an OAuth token before templating so `{{access_token}}` is already set.
    /// Returns variable names that were newly written, and a non-fatal message.
    async fn prepare_oauth(&self) -> (Vec<String>, Option<String>) {
        let chain = crate::auth::auth_chain(&self.test.inherited_auth, self.test.auth.as_ref());
        let vars = self.config.snapshot_variables();
        let resolve = |s: &str| self.templates.resolve_str(s, None);
        match crate::auth::oauth_need(&chain, resolve, &vars) {
            crate::auth::OauthNeed::None => (Vec::new(), None),
            crate::auth::OauthNeed::Use { token_var, access } => {
                self.config.variables.write().insert(token_var, access);
                (Vec::new(), None)
            }
            crate::auth::OauthNeed::Failed(msg) => (Vec::new(), Some(msg)),
            crate::auth::OauthNeed::Fetch(job) => match crate::oauth::fetch_token(&job.url, &job.form).await {
                Ok(tokens) => {
                    crate::auth::remember_token(&job.cache_key, &tokens.access_token, &tokens.refresh_token, tokens.expires_in);
                    let mut written = vec![job.token_var.clone()];
                    let mut vars = self.config.variables.write();
                    vars.insert(job.token_var, tokens.access_token);
                    if !tokens.refresh_token.is_empty() {
                        vars.insert(job.refresh_var.clone(), tokens.refresh_token);
                        written.push(job.refresh_var);
                    }
                    (written, None)
                }
                Err(err) => (Vec::new(), Some(format!("[oauth] {err}"))),
            },
        }
    }

    fn resolved_request_options(&self) -> Option<crate::models::RequestOptions> {
        let mut opts = self.test.request_options.clone()?;
        if let Some(path) = opts.client_cert.as_mut() {
            *path = self.templates.resolve_str(path, None);
        }
        if let Some(path) = opts.client_key.as_mut() {
            *path = self.templates.resolve_str(path, None);
        }
        Some(opts)
    }

    fn apply_auth_headers(&self, headers: &mut HashMap<String, String>) {
        let chain = crate::auth::auth_chain(&self.test.inherited_auth, self.test.auth.as_ref());
        let Some(spec) = crate::auth::effective_auth(&chain) else { return };
        let resolve = |s: &str| self.templates.resolve_str(s, None);
        if spec.get("type").and_then(|v| v.as_str()) == Some("oauth2") {
            let name = spec.get("token_var").and_then(|v| v.as_str()).filter(|s| !s.is_empty()).unwrap_or("access_token");
            let token = self.config.variables.read().get(name).cloned().unwrap_or_default();
            if !token.is_empty() {
                crate::auth::insert_header(headers, "Authorization", format!("Bearer {token}"));
            }
            return;
        }
        for (k, v) in crate::auth::resolve_auth_headers(Some(&spec), resolve) {
            crate::auth::insert_header(headers, &k, v);
        }
    }

    fn is_websocket(&self) -> bool {
        self.test.target_type == "websocket"
    }

    async fn prepare(&self) -> Prepared {
        let (oauth_vars, mut script_error) = self.prepare_oauth().await;
        let raw_url = self.templates.resolve_str(&self.test.url, None);
        let target_url = resolve_target(&self.config.base_url, &raw_url);

        let mut resolved_headers = HashMap::new();
        for (k, v) in &self.test.headers {
            let val_str = match v {
                Value::String(s) => self.templates.resolve_str(s, None),
                other => other.to_string(),
            };
            resolved_headers.insert(k.clone(), val_str);
        }
        self.apply_auth_headers(&mut resolved_headers);
        if !resolved_headers.keys().any(|k| k.eq_ignore_ascii_case("cookie")) {
            if let Some(cookie) = crate::cookies::header_for(&self.config.cookie_scope, &cookie_url(&target_url)) {
                resolved_headers.insert("Cookie".into(), cookie);
            }
        }

        let mut resolved_payload = if self.is_websocket() {
            Value::String(self.templates.resolve_str(&self.test.ws_message, None))
        } else {
            self.templates.resolve(&self.test.payload, None)
        };
        let mut target_url = target_url;

        // Pre-request script: after templating, before dispatch. A failing script
        // never blocks the request; its message is reported in `error`.
        let mut script_vars = oauth_vars;
        if !self.test.pre_request_script.trim().is_empty() {
            let vars = self.config.snapshot_variables();
            match crate::scripting::run_pre_request(
                &self.test.pre_request_script,
                &target_url,
                &self.test.method,
                &resolved_headers,
                &resolved_payload,
                &vars,
            )
            .await
            {
                Ok(r) => {
                    target_url = r.url;
                    resolved_headers = r.headers;
                    resolved_payload = r.body;
                    script_vars.extend(r.changed_vars.keys().cloned());
                    self.config.variables.write().extend(r.changed_vars);
                }
                Err(e) => note(&mut script_error, format!("[pre-request script] {e}")),
            }
        }

        Prepared { url: target_url, headers: resolved_headers, payload: resolved_payload, script_vars, script_error }
    }

    /// Runs the request once. WebSocket endpoints open a connection, send their
    /// message, wait for one reply and close.
    pub async fn execute_single(&self) -> Result<SingleExecutionOutput, String> {
        if self.is_websocket() {
            return self.execute_ws().await.map_err(|e| e.message);
        }
        let prepared = self.prepare().await;
        let options = self.resolved_request_options();
        let res = self
            .transport
            .execute(&self.test, &prepared.url, &prepared.headers, &prepared.payload, options.as_ref())
            .await;
        self.finish(prepared, res, None).await
    }

    /// Like `execute_single` for a WebSocket endpoint, but says in which phase it failed.
    pub async fn execute_ws(&self) -> Result<SingleExecutionOutput, WsError> {
        let prepared = self.prepare().await;
        let started = Instant::now();
        let result = async {
            let mut connection = self.ws_connect(&prepared).await?;
            let output = self.ws_exchange(&mut connection, &prepared, Some(started)).await?;
            connection.close().await;
            Ok(output)
        }
        .await;
        match result {
            Ok((res, exchange)) => self.finish(prepared, Ok(res), Some(exchange)).await.map_err(|message| WsError { phase: "receive", message }),
            Err(WsError { phase, message }) => {
                let message = self.finish(prepared, Err(message), None).await.err().unwrap_or_default();
                Err(WsError { phase, message })
            }
        }
    }

    async fn ws_connect(&self, prepared: &Prepared) -> Result<WsConnection, WsError> {
        let options = self.resolved_request_options();
        let connection = WsConnection::connect(&ws_url(&prepared.url), &prepared.headers, options.as_ref()).await?;
        crate::cookies::remember(&self.config.cookie_scope, &cookie_url(&prepared.url), &connection.set_cookies);
        Ok(connection)
    }

    /// Sends the prepared message. Time runs from `since`, or from the send itself.
    async fn ws_exchange(&self, connection: &mut WsConnection, prepared: &Prepared, since: Option<Instant>) -> Result<(HttpExecutionResult, WsExchange), WsError> {
        let message = match &prepared.payload {
            Value::String(s) => s.clone(),
            other => other.to_string(),
        };
        let started = since.unwrap_or_else(Instant::now);
        self.metrics.record_ws_message_sent();
        let (body, exchange) = match connection.exchange(&message, &self.test.ws_message_type).await {
            Ok(reply) => reply,
            Err(e) => {
                if matches!(e.phase, "send" | "receive") {
                    self.metrics.record_ws_disconnect();
                }
                return Err(e);
            }
        };
        let time_ms = started.elapsed().as_secs_f64() * 1000.0;
        self.metrics.record_ws_message_received();
        let json = if exchange.received_type == "text" { serde_json::from_str(&body).ok() } else { None };
        let res = HttpExecutionResult { status: 200, time_ms, body, json, headers: connection.headers.clone(), set_cookies: Vec::new() };
        Ok((res, exchange))
    }

    /// Records the result and runs everything that follows a response.
    async fn finish(&self, prepared: Prepared, res: Result<HttpExecutionResult, String>, ws: Option<WsExchange>) -> Result<SingleExecutionOutput, String> {
        let Prepared { url: target_url, headers: resolved_headers, payload: resolved_payload, mut script_vars, mut script_error } = prepared;
        match res {
            Ok(http_res) => {
                let is_rate_limited = http_res.status == 429
                    || http_res.body.to_lowercase().contains("rate limit")
                    || http_res.body.to_lowercase().contains("too many requests");

                let retry_after = http_res
                    .headers
                    .iter()
                    .find(|(k, _)| k.eq_ignore_ascii_case("retry-after"))
                    .map(|(_, v)| v.clone());

                self.metrics.record_response(
                    http_res.status,
                    http_res.time_ms,
                    is_rate_limited,
                    retry_after,
                );
                crate::cookies::remember(&self.config.cookie_scope, &target_url, &http_res.set_cookies);
                if !self.test.post_request_script.trim().is_empty() {
                    let response = serde_json::json!({
                        "status": http_res.status,
                        "body": http_res.body,
                        "json": http_res.json,
                        "headers": http_res.headers,
                    });
                    let vars = self.config.snapshot_variables();
                    match crate::scripting::run_post_request(
                        &self.test.post_request_script,
                        &target_url,
                        &self.test.method,
                        &resolved_headers,
                        &resolved_payload,
                        &vars,
                        &response,
                    )
                    .await
                    {
                        Ok(r) => {
                            script_vars.extend(r.changed_vars.keys().cloned());
                            self.config.variables.write().extend(r.changed_vars);
                        }
                        Err(e) => note(&mut script_error, format!("[post-request script] {e}")),
                    }
                }

                let eval_ctx = ExecutionResponseContext {
                    status: http_res.status,
                    time_ms: http_res.time_ms,
                    body: &http_res.body,
                    json: http_res.json.as_ref(),
                    headers: &http_res.headers,
                };
                let assertions = evaluate_assertions(&self.test.assertions, &eval_ctx);

                let mut extracted = script_vars;
                if (200..300).contains(&http_res.status) && !self.test.extractors.is_empty() {
                    let mut lock = self.config.variables.write();
                    extracted.extend(ResponseExtractor::apply(
                        &self.test,
                        http_res.json.as_ref(),
                        &http_res.headers,
                        &mut lock,
                    ));
                }

                Ok(SingleExecutionOutput {
                    endpoint_id: self.test.id.clone(),
                    endpoint_name: self.test.name.clone(),
                    status: http_res.status,
                    time_ms: http_res.time_ms,
                    target_url,
                    method: if ws.is_some() { "WS".into() } else { self.test.method.clone() },
                    headers: http_res.headers,
                    body: http_res.body,
                    json: http_res.json,
                    assertions,
                    extracted,
                    rate_limited: is_rate_limited,
                    error: script_error,
                    ws,
                })
            }
            Err(err) => {
                self.metrics.record_error();
                Err(match script_error {
                    Some(se) => format!("{err}\n{se}"),
                    None => err,
                })
            }
        }
    }

    pub async fn run_load<F>(&self, mut on_step: F) -> MetricsSnapshot
    where
        F: FnMut(&MetricsSnapshot, Option<&SingleExecutionOutput>),
    {
        self.run_mode("load", &serde_json::json!({}), &mut on_step, &mut |_| {}).await
    }

    /// Dispatch one of the traffic modes. `params` is the raw `/run` body; unknown
    /// modes fall back to a plain load run. `on_log` receives phase messages.
    pub async fn run_mode<F, L>(&self, mode: &str, params: &Value, on_step: &mut F, on_log: &mut L) -> MetricsSnapshot
    where
        F: FnMut(&MetricsSnapshot, Option<&SingleExecutionOutput>),
        L: FnMut(String),
    {
        self.metrics.reset();
        match mode.trim().to_lowercase().as_str() {
            "ramp" => self.run_ramp(params, on_step, on_log).await,
            "spike" => self.run_spike(params, on_step, on_log).await,
            "soak" => self.run_soak(params, on_step, on_log).await,
            "rate_probe" => self.run_rate_probe(params, on_step, on_log).await,
            "capacity" => self.run_capacity(params, on_step, on_log).await,
            "fuzz" => self.run_fuzz(params, on_step, on_log).await,
            "benchmark" => self.run_benchmark(params, on_step, on_log).await,
            "websocket" if self.is_websocket() => self.run_websocket(on_step, on_log).await,
            "websocket" => {
                on_log("[websocket] This is not a WebSocket endpoint; sending HTTP requests in Load mode".into());
                self.run_batches(self.concurrency, self.max_requests, self.delay_ms, None, on_step).await
            }
            other => {
                if other != "load" {
                    on_log(format!("[run_mode] Unknown mode '{}', falling back to 'load'", other));
                }
                self.run_batches(self.concurrency, self.max_requests, self.delay_ms, None, on_step).await
            }
        }
        self.metrics.snapshot()
    }

    /// Fire `total` requests in batches of `workers`, pausing `delay_ms` between batches.
    async fn run_batches<F>(&self, workers: usize, total: u64, delay_ms: u64, payload: Option<&Value>, on_step: &mut F)
    where
        F: FnMut(&MetricsSnapshot, Option<&SingleExecutionOutput>),
    {
        let mut completed = 0u64;
        while completed < total && !self.is_stopped() {
            let batch_size = (workers.max(1) as u64).min(total - completed) as usize;
            let mut handles = Vec::with_capacity(batch_size);
            for _ in 0..batch_size {
                let mut this = self.clone_ref();
                if let Some(p) = payload {
                    this.test.payload = p.clone();
                }
                handles.push(tokio::spawn(async move { this.execute_single().await }));
            }
            for handle in handles {
                if let Ok(res) = handle.await {
                    completed += 1;
                    let snap = self.metrics.snapshot();
                    on_step(&snap, res.as_ref().ok());
                }
            }
            if delay_ms > 0 && !self.is_stopped() {
                sleep(Duration::from_millis(delay_ms)).await;
            }
        }
    }

    /// Submit requests on a fixed schedule (one every `interval`) until `count` is
    /// reached or `deadline` passes, with at most `concurrency` in flight.
    async fn run_paced<F>(&self, interval: Duration, count: Option<u64>, deadline: Option<Instant>, concurrency: usize, on_step: &mut F)
    where
        F: FnMut(&MetricsSnapshot, Option<&SingleExecutionOutput>),
    {
        let (tx, mut rx) = mpsc::unbounded_channel::<Result<SingleExecutionOutput, String>>();
        let sem = Arc::new(tokio::sync::Semaphore::new(concurrency.max(1)));
        let mut sent = 0u64;
        let mut next_send = Instant::now();
        loop {
            if self.is_stopped() || count.map_or(false, |c| sent >= c) || deadline.map_or(false, |d| Instant::now() >= d) {
                break;
            }
            // Anchor to the schedule, not to "now", so request latency does not drag the rate down.
            let now = Instant::now();
            if next_send > now {
                sleep(next_send - now).await;
            }
            next_send += interval;
            let permit = Arc::clone(&sem).acquire_owned().await.expect("semaphore closed");
            let this = self.clone_ref();
            let tx = tx.clone();
            tokio::spawn(async move {
                let res = this.execute_single().await;
                drop(permit);
                let _ = tx.send(res);
            });
            sent += 1;
            while let Ok(res) = rx.try_recv() {
                on_step(&self.metrics.snapshot(), res.as_ref().ok());
            }
        }
        drop(tx);
        while let Some(res) = rx.recv().await {
            on_step(&self.metrics.snapshot(), res.as_ref().ok());
        }
    }

    async fn run_ramp<F, L>(&self, p: &Value, on_step: &mut F, on_log: &mut L)
    where
        F: FnMut(&MetricsSnapshot, Option<&SingleExecutionOutput>),
        L: FnMut(String),
    {
        let start = u64_of(p, "ramp_start", 1).max(1) as usize;
        let end = u64_of(p, "ramp_end", 16).max(1) as usize;
        let step = Duration::from_secs_f64(f64_of(p, "ramp_step_duration", 10.0).max(0.1));
        let max_requests = u64_of(p, "max_requests", 500);
        let delay_ms = (f64_of(p, "delay", 0.05) * 1000.0) as u64;
        let mut workers = start;
        on_log(format!("[ramp] Starting ramp: {} -> {} workers, step={:?}, max_requests={}", workers, end, step, max_requests));
        let mut step_deadline = Instant::now() + step;
        let mut completed = 0u64;
        while completed < max_requests && !self.is_stopped() {
            if Instant::now() >= step_deadline && workers < end {
                workers = (workers * 2).min(end);
                on_log(format!("[ramp] Workers increased to {}", workers));
                step_deadline = Instant::now() + step;
            }
            let batch = (workers as u64).min(max_requests - completed);
            self.run_batches(workers, batch, delay_ms, None, on_step).await;
            completed += batch;
        }
        on_log(format!("[ramp] Finished. workers reached={}", workers));
    }

    async fn run_spike<F, L>(&self, p: &Value, on_step: &mut F, on_log: &mut L)
    where
        F: FnMut(&MetricsSnapshot, Option<&SingleExecutionOutput>),
        L: FnMut(String),
    {
        let baseline = u64_of(p, "baseline_workers", 2).max(1) as usize;
        let peak = u64_of(p, "peak_workers", 20).max(1) as usize;
        let delay_ms = (f64_of(p, "delay", 0.05) * 1000.0) as u64;
        let phases = [
            ("baseline", baseline, u64_of(p, "baseline_requests", 50)),
            ("peak", peak, u64_of(p, "peak_requests", 200)),
            ("recovery", baseline, u64_of(p, "recovery_requests", 50)),
        ];
        for (name, workers, n) in phases {
            if self.is_stopped() {
                break;
            }
            on_log(format!("[spike] === Phase: {} | workers={} | requests={} ===", name, workers, n));
            self.run_batches(workers, n, delay_ms, None, on_step).await;
            on_log(format!("[spike] Phase {} complete.", name));
        }
    }

    async fn run_soak<F, L>(&self, p: &Value, on_step: &mut F, on_log: &mut L)
    where
        F: FnMut(&MetricsSnapshot, Option<&SingleExecutionOutput>),
        L: FnMut(String),
    {
        let duration = f64_of(p, "duration_s", 300.0).max(1.0);
        let rps = f64_of(p, "rps", 5.0).max(0.001);
        let concurrency = u64_of(p, "concurrency", 1).max(1) as usize;
        on_log(format!("[soak] Starting: duration={}s rps={} concurrency={}", duration, rps, concurrency));
        let deadline = Instant::now() + Duration::from_secs_f64(duration);
        self.run_paced(Duration::from_secs_f64(1.0 / rps), None, Some(deadline), concurrency, on_step).await;
        let snap = self.metrics.snapshot();
        on_log(format!("[soak] Finished. duration={}s attempts={} avg_rps={}", snap.elapsed_s.round(), snap.attempts, snap.rps));
    }

    async fn run_rate_probe<F, L>(&self, p: &Value, on_step: &mut F, on_log: &mut L)
    where
        F: FnMut(&MetricsSnapshot, Option<&SingleExecutionOutput>),
        L: FnMut(String),
    {
        let mut rps = f64_of(p, "start_rps", 1.0).max(0.001);
        let step_rps = f64_of(p, "step_rps", 1.0).max(0.001);
        let step_requests = u64_of(p, "step_requests", 20).max(1);
        let max_rps = f64_of(p, "max_rps", 100.0);
        on_log(format!("[probe] Starting rate probe: {} -> {} rps, step={}, step_requests={}", rps, max_rps, step_rps, step_requests));
        let mut found = None;
        while rps <= max_rps && !self.is_stopped() {
            let before = self.metrics.snapshot().rate_limited;
            on_log(format!("[probe] Testing at {:.1} rps ...", rps));
            self.run_paced(Duration::from_secs_f64(1.0 / rps), Some(step_requests), None, step_requests as usize, on_step).await;
            if self.metrics.snapshot().rate_limited > before {
                self.metrics.set_probe_threshold(rps);
                on_log(format!("[probe] Rate limit threshold found at {:.1} rps", rps));
                found = Some(rps);
                break;
            }
            on_log(format!("[probe] No rate limit at {:.1} rps. Stepping up.", rps));
            rps = ((rps + step_rps) * 1000.0).round() / 1000.0;
        }
        if found.is_none() && !self.is_stopped() {
            on_log(format!("[probe] No rate limit detected up to {:.1} rps", max_rps));
        }
        on_step(&self.metrics.snapshot(), None);
    }

    async fn run_capacity<F, L>(&self, p: &Value, on_step: &mut F, on_log: &mut L)
    where
        F: FnMut(&MetricsSnapshot, Option<&SingleExecutionOutput>),
        L: FnMut(String),
    {
        let mut rps = f64_of(p, "start_rps", 5.0).max(0.1);
        let step_rps = f64_of(p, "step_rps", 5.0).max(0.1);
        let step_requests = u64_of(p, "step_requests", 30).max(1);
        let max_rps = f64_of(p, "max_rps", 200.0);
        let p95_limit = f64_of(p, "p95_limit_ms", 500.0);
        let error_limit = f64_of(p, "error_limit_pct", 1.0);
        let success_min = f64_of(p, "success_min_pct", 99.0);
        let workers = ((max_rps as usize) + 1).clamp(2, 256);
        on_log(format!("[capacity] Starting {:.1} -> {:.1} rps; SLO p95<={:.0}ms errors<={:.1}% success>={:.1}%", rps, max_rps, p95_limit, error_limit, success_min));
        let mut broke = false;
        while rps <= max_rps && !self.is_stopped() {
            let before = self.metrics.snapshot();
            let offset = self.metrics.latency_count();
            on_log(format!("[capacity] Testing {:.1} rps ({} requests) ...", rps, step_requests));
            self.run_paced(Duration::from_secs_f64(1.0 / rps), Some(step_requests), None, workers, on_step).await;
            let after = self.metrics.snapshot();
            let attempts = after.attempts - before.attempts;
            let successes = after.success - before.success;
            let failures = (after.errors - before.errors) + (after.rate_limited - before.rate_limited);
            let p95 = self.metrics.p95_since(offset);
            let error_pct = if attempts > 0 { failures as f64 / attempts as f64 * 100.0 } else { 100.0 };
            let success_pct = if attempts > 0 { successes as f64 / attempts as f64 * 100.0 } else { 0.0 };
            let mut reasons = Vec::new();
            if p95 > p95_limit {
                reasons.push(format!("p95 {:.0}ms > {:.0}ms", p95, p95_limit));
            }
            if error_pct > error_limit {
                reasons.push(format!("errors {:.1}% > {:.1}%", error_pct, error_limit));
            }
            if success_pct < success_min {
                reasons.push(format!("success {:.1}% < {:.1}%", success_pct, success_min));
            }
            on_log(format!("[capacity] {:.1} rps result: p95={:.0}ms errors={:.1}% success={:.1}%", rps, p95, error_pct, success_pct));
            if !reasons.is_empty() {
                let reason = reasons.join("; ");
                self.metrics.set_capacity_breaking(rps, reason.clone());
                on_log(format!("[capacity] Breaking point: {:.1} rps - {}", rps, reason));
                broke = true;
                break;
            }
            self.metrics.set_capacity_safe(rps);
            on_step(&self.metrics.snapshot(), None);
            rps = ((rps + step_rps) * 1000.0).round() / 1000.0;
        }
        let snap = self.metrics.snapshot();
        if !broke && !self.is_stopped() {
            on_log(format!("[capacity] SLO remained healthy through {:.1} rps", snap.capacity_safe_rps.unwrap_or(0.0)));
        }
        on_step(&snap, None);
    }

    async fn run_fuzz<F, L>(&self, p: &Value, on_step: &mut F, on_log: &mut L)
    where
        F: FnMut(&MetricsSnapshot, Option<&SingleExecutionOutput>),
        L: FnMut(String),
    {
        let fuzz_types: HashMap<String, String> = p
            .get("fuzz_types")
            .and_then(|v| serde_json::from_value(v.clone()).ok())
            .unwrap_or_default();
        let max_requests = u64_of(p, "max_requests", 100);
        let concurrency = u64_of(p, "concurrency", 1).max(1) as usize;
        let delay_ms = (f64_of(p, "delay", 0.05) * 1000.0) as u64;
        let fields: Vec<&String> = fuzz_types.keys().collect();
        on_log(format!("[fuzz] Starting: fields={:?} max_requests={} concurrency={}", fields, max_requests, concurrency));
        let mut i = 0usize;
        while (i as u64) < max_requests && !self.is_stopped() {
            let mut payload = self.test.payload.clone();
            if !payload.is_object() {
                payload = Value::Object(Default::default());
            }
            let obj = payload.as_object_mut().unwrap();
            for (field, kind) in &fuzz_types {
                obj.insert(field.clone(), fuzz_value(&kind.to_lowercase(), i));
            }
            let batch = (concurrency as u64).min(max_requests - i as u64);
            self.run_batches(concurrency, batch, delay_ms, Some(&payload), on_step).await;
            i += batch as usize;
        }
        on_log("[fuzz] Finished.".to_string());
    }

    async fn run_benchmark<F, L>(&self, p: &Value, on_step: &mut F, on_log: &mut L)
    where
        F: FnMut(&MetricsSnapshot, Option<&SingleExecutionOutput>),
        L: FnMut(String),
    {
        let samples = u64_of(p, "n_samples", 100);
        let warmup = u64_of(p, "warmup", 10);
        on_log(format!("[benchmark] Warming up ({} requests, stats discarded) ...", warmup));
        self.run_batches(1, warmup, 0, None, &mut |_, _| {}).await;
        self.metrics.reset();
        on_log(format!("[benchmark] Warmup done. Running {} samples ...", samples));
        self.run_batches(1, samples, 0, None, on_step).await;
        let l = self.metrics.snapshot().latency_ms;
        on_log(format!(
            "[benchmark] Results: p50={}ms p75={}ms p90={}ms p95={}ms p99={}ms p999={}ms",
            l.p50, l.p75, l.p90, l.p95, l.p99, l.p999
        ));
    }

    /// Each worker keeps one connection open and sends its share of the messages,
    /// waiting for a reply to each. A lost connection is reopened for the next message.
    async fn run_websocket<F, L>(&self, on_step: &mut F, on_log: &mut L)
    where
        F: FnMut(&MetricsSnapshot, Option<&SingleExecutionOutput>),
        L: FnMut(String),
    {
        let workers = (self.concurrency as u64).min(self.max_requests).max(1);
        on_log(format!("[websocket] {} connections, {} messages", workers, self.max_requests));
        let (tx, mut rx) = mpsc::unbounded_channel::<Result<SingleExecutionOutput, String>>();
        for worker in 0..workers {
            let messages = self.max_requests / workers + u64::from(worker < self.max_requests % workers);
            let this = self.clone_ref();
            let tx = tx.clone();
            tokio::spawn(async move {
                let mut connection = None;
                for sent in 0..messages {
                    if sent > 0 && this.delay_ms > 0 {
                        sleep(Duration::from_millis(this.delay_ms)).await;
                    }
                    if this.is_stopped() {
                        break;
                    }
                    let _ = tx.send(this.ws_message(&mut connection).await);
                }
                if let Some(connection) = connection {
                    connection.close().await;
                }
            });
        }
        drop(tx);
        while let Some(res) = rx.recv().await {
            on_step(&self.metrics.snapshot(), res.as_ref().ok());
            if let Err(err) = res {
                on_log(format!("[websocket] {err}"));
            }
        }
    }

    /// One message on a worker's connection, opening it first when there is none.
    async fn ws_message(&self, connection: &mut Option<WsConnection>) -> Result<SingleExecutionOutput, String> {
        let prepared = self.prepare().await;
        let mut current = match connection.take() {
            Some(open) => open,
            None => match self.ws_connect(&prepared).await {
                Ok(open) => open,
                Err(e) => return self.finish(prepared, Err(e.message), None).await,
            },
        };
        match self.ws_exchange(&mut current, &prepared, None).await {
            Ok((res, exchange)) => {
                *connection = Some(current);
                self.finish(prepared, Ok(res), Some(exchange)).await
            }
            Err(e) => self.finish(prepared, Err(e.message), None).await,
        }
    }

    fn clone_ref(&self) -> Self {
        Self {
            test: self.test.clone(),
            config: self.config.clone(),
            concurrency: self.concurrency,
            delay_ms: self.delay_ms,
            max_requests: self.max_requests,
            stop_flag: Arc::clone(&self.stop_flag),
            metrics: self.metrics.clone(),
            transport: HttpTransport::new(),
            templates: TemplateResolver::new(Arc::clone(&self.config.variables)),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fuzz_values_follow_type() {
        assert_eq!(fuzz_value("sql", 1), Value::from(SQL_PAYLOADS[1]));
        assert_eq!(fuzz_value("sql", 5), Value::from(SQL_PAYLOADS[1]));
        assert_eq!(fuzz_value("empty", 0), Value::from(""));
        assert_eq!(fuzz_value("long", 0).as_str().unwrap().len(), 10000);
        assert!(fuzz_value("number", 0).is_number());
        assert!(fuzz_value("email", 0).as_str().unwrap().ends_with("@fuzz.test"));
        assert_eq!(fuzz_value("string", 0).as_str().unwrap().len(), 8);
    }

    #[tokio::test]
    async fn benchmark_mode_discards_warmup_and_reports_samples() {
        // Unresolvable host: every request errors fast, which is enough to count attempts.
        let test = EndpointTest::new(None, "t".into(), "http://127.0.0.1:1/x".into(), Some("GET".into()));
        let tester = APITester::new(test, TestConfig::default(), 1, 0, 1, None);
        let mut logs = Vec::new();
        let snap = tester
            .run_mode("benchmark", &serde_json::json!({ "n_samples": 3, "warmup": 2 }), &mut |_, _| {}, &mut |l| logs.push(l))
            .await;
        assert_eq!(snap.attempts, 3);
        assert!(logs.iter().any(|l| l.starts_with("[benchmark] Results")));
    }
}
