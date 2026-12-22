# Changelog

All notable changes to Beacon are documented here. Version numbers match the
tags and installers published in [GitHub Releases](https://github.com/nannndev/beacon/releases).


::: v-pre

## [Unreleased]

## [0.14.0] - 2026-12-22

### Added

- **Parallel runs across projects**: Each project can have its own load test or scenario in progress at the same time, with separate results and **Stop**.
- **Runs in the project list**: The sidebar marks every project with a run in progress. Hover over it to see the endpoint, progress, and errors, view its results, or stop it. Projects whose run ended while you were elsewhere are marked too.
- **Results panel**: Live monitor, Scenario, and Response are now tabs in a resizable panel under the endpoint list, so results are visible as soon as a run starts.
- **Run in a chosen project**: `/run`, `/send`, `/scenario/start`, and `/history/groups` accept optional `project_id` and `environment_id`. Without them the active project is used, as before.

### Changed

- **WebSocket mode** counts every requested message and reopens a lost connection for the next one. The Live Monitor shows messages sent, replies, and lost connections, and the mode now has its own settings: connections, messages, and delay.
- A project runs one load test or scenario at a time. Starting another there explains what is running instead of leaving the first one without a Stop button.
- Cookies are kept per project instead of shared by every project that uses the same host. Cookies saved by earlier versions stay available to all projects until a project receives its own.
- `/ws` accepts an optional `run_id` to receive the events of one run only.
- The workspace has a single **Run All** button, which uses the selected test mode. The environment selector moved to the project header.
- The AI agent character now stands in the sidebar. Drag it out to place it anywhere, or drop it back to dock it.

### Fixed

- WebSocket endpoints and **WebSocket** mode work again. They failed in every version since the Rust backend. Send, scenarios, the other test modes, monitoring, and the CLI open a `ws://` or `wss://` connection per request.
- Importing a Beacon project keeps its WebSocket endpoints, and `beacon validate` accepts them.
- **Save to Workspace** on the Security page saves the endpoint instead of failing.
- The AI agent sees the status, time, and assertion results of the last response. It was told that every assertion had failed.
- Help tooltips on test mode settings appear on hover.
- The frontend build fails on type errors. It did not check any files before.
- Switching projects during a run no longer shows the other project's stats, logs, scenario, or response.
- Run All and folder runs finish against the project they started in instead of failing with "Endpoint not found".
- Values refreshed by extractors are saved to the project and environment the run started with, even after switching away.
- Run notifications use the settings of the project that owns the run.
- Test data loaded in one project is no longer sent with runs in another.
- Run All in Load mode respects saved endpoint overrides.

## [0.13.0] - 2026-12-16

### Added

- **Scoped Security Audits (`beacon-sec`)**: Run multi-round autonomous security audits against your APIs with strict host scope boundaries, private-IP blocking, human-in-the-loop mutation approvals, SHA-256 content-addressed evidence receipts, interactive SVG Asset & Exploration graphs, recon ingestion (Nuclei, Subfinder, Nmap, URL lists), retesting, webhook notifications, and Markdown/CSV exports.
- **HTTP/HTTPS MITM & SOCKS5 Capture Proxy (`beacon-proxy`)**: Embedded capture proxy (`:8888`) with automatic persistent Root CA certificate generation (`/proxy/ca.crt`), live HTTPS MITM inspection, optional LAN listening, RFC 1928 SOCKS5 proxy (`:1080`), full-body traffic search, request/response rewrite rules, HAR 1.2 export, one-click self-test capture, and Save to Workspace.
- **Beacon AI Security & Proxy Tools**: 6 new tools (`beacon_security_audit`, `beacon_security_status`, `beacon_security_findings`, `beacon_proxy_inspect`, `beacon_proxy_control`, `beacon_proxy_add_rule`) so Beacon AI can launch audits, review findings, inspect captured traffic, and inject rewrite rules from chat.
- **Security Page & Project Picker**: New `/security` workspace view with project/environment/endpoint selection, goal presets, master-detail findings & graph inspector, and Setup & CA modal.

### Fixed

- **Environment Editor input reliability**: Fixed key/value field clearing, stale closures during rapid typing, browser autofill interference, and modal scrolling in `EnvironmentsDialog` and `KVEditor`.
- **Duplicate splash screen & Vite dev proxy**: Removed duplicate preloader overlay and fixed `/sec/` proxy routing so `/security` SPA navigation loads cleanly.

## [0.12.1] - 2026-11-17

### Added

- **Code to project from the chat**: Ask Beacon AI to analyze a local folder or a GitHub repository ("import repo acme/shop-api"). It summarizes the frameworks, modules, auth, and routes, then creates a project with a folder per module and a base URL environment. The MCP server gets the same two tools, `beacon_analyze_code` and `beacon_import_code`.

### Fixed

- **Request errors explained**: A 4xx or 5xx response now shows its status, headers, and body instead of an empty "Request failed" box. "Request failed" only appears when no response arrived, and it always says why.
- **Unsaved edits are sent, or rejected with a reason**: Sending an edited request no longer falls back silently to the saved version when the edit is invalid.
- **Creating endpoints through the API**: `POST /tests` no longer requires an `id` or `name`.

## [0.12.0] - 2026-11-17

### Added

- **GitHub integration**: Connect with a personal access token, stored encrypted on your machine. Beacon reads a repository or local project's code, summarizes its API, and generates a collection you can import.
- **Agent characters**: Pick a character and personality for Beacon AI, and set its tone (formal, friendly, casual) and emotion (calm, warm, expressive).
- **Folders from the agent**: Beacon AI and the MCP server can create, rename, delete, move, and reorder folders, and place new endpoints straight into a folder.
- **More agent and MCP tools**: 23 tools now, adding endpoint search, project config, duplicate, single-endpoint runs, curl import, and Postman / OpenAPI / Swagger / Insomnia / HAR import.
- **Full Rust backend parity**: Run history (including history from earlier versions), scenarios, project import and export, global variables, CSV and JSON test data, GraphQL introspection, Git-backed projects and file sync, LAN project sharing, and pre-request scripts all work again.
- **Notifications and monitoring**: Discord and Slack summaries after runs, and a scheduled monitor that re-checks a project every few minutes.
- **AI Gateway logins**: Sign in with Kimi, Muse, Nous, and Kilo Code, and chat through Claude, Gemini, Copilot, and those accounts, not only ChatGPT. Expiring tokens refresh automatically.
- **Full CLI**: `beacon validate`, `beacon list`, data-driven runs, JSON and JUnit reports, GitHub Actions output, and `beacon ci init github`.

### Improved

- **Signed and notarized macOS app**: The macOS build is signed with a Developer ID and notarized by Apple, so it opens without a security warning.
- **Clearer request errors**: A failed request now says why, such as "No route to host" or "connection refused", instead of only "error sending request".

### Fixed

- **Local network APIs on macOS**: Requests to APIs on your network (192.168.x.x) failed instantly even with Local Network access turned on. Beacon now asks for permission, and the permission covers the part of Beacon that sends requests.
- **GitHub Copilot login stuck on "Waiting"**: Login now finishes after you authorize in the browser.
- **AI Gateway logins**: ChatGPT / Codex login, callback ports already in use, and error messages that showed only "HTTP 400" are fixed.

## [0.11.0] - 2026-11-12

### Added

- **Native Rust engine**: The backend, CLI, and MCP server now run on one Rust engine. Load, ramp, spike, soak, rate probe, capacity, fuzz, and benchmark runs all work in Rust, and paced modes keep to the RPS you configure.
- **Beacon AI agent**: Ask in plain language to list, switch, or create projects, build endpoints, chain collections, and run load tests. The agent sees the project, environment, and endpoint you have open, and asks one short question when the target project is unclear.
- **Agent scope and step limit**: Choose Global to let the agent work across every project, or Workspace to lock it to the open one. The step limit now goes from 6 to unlimited.
- **Documented responses from the agent**: `beacon_capture_baseline` saves a live response as the documented example and adds assertions. `beacon_set_example_response` writes the example from your handler code before the API is up.
- **One tool set for MCP and the app**: The MCP server now exposes the same 15 tools as the built-in agent.

### Improved

- **Notifications**: Toasts show an icon and a close button, support a warning type, merge repeats, and never stack more than four.
- **Animations**: The agent drawer opens from the mascot like a macOS panel, chat bubbles slide in from their side, and the mascot animates more smoothly. All of it respects reduced motion.

### Fixed

- **Runs that never finished**: Load runs now report completion, so the UI no longer stays on "running".
- **Ignored test modes**: Starting a run in any mode other than Load used to run a plain load test instead.
- **Overflowing dialogs**: Dialogs, including Export, now fit the window and scroll inside.
- **Missing animations**: Dialog and toast animations did nothing because a styling plugin was missing. It is now installed.

[Compare 0.10.0 → 0.11.0](https://github.com/nannndev/beacon/compare/v0.10.0...v0.11.0)

## [0.10.0] - 2026-11-02

### Added

- **Quick edit**: A new button on each request row (tree and table) opens a small dialog to edit just the query params and body, then **Save** or **Save & Send** (⌘/Ctrl + Enter) without opening the full editor.
- **`{{` autocomplete**: Typing `{{` in any text field (body, params, headers, URL, dialogs) lists environment variables and dynamic generators; use arrow keys and Enter or Tab to insert.
- **New generators**: `{{random_name}}`, `{{random_bool}}`, `{{iso_date}}`, and `{{random_choice:a|b|c}}`, resolved fresh per request and accepted by the CLI validator.
- **Scheduled monitor**: Project Settings can re-run every request in a project every 5, 15, 30, or 60 minutes while Beacon is open, show the last result, and post it to the project's Discord or Slack webhooks.
- **Endpoint naming guidance for agents**: The `beacon-api-workbench` skill and MCP tool descriptions now ask agents to give endpoints verb + resource names (for example "List sessions") instead of `METHOD path`.

### Fixed

- **Body field types**: Editing a body in the Fields view no longer turns numbers, booleans, objects, and arrays into strings.

[Compare 0.9.0 → 0.10.0](https://github.com/nannndev/beacon/compare/v0.9.0...v0.10.0)

## [0.9.0] - 2026-10-31

### Added

- **Interactive HTML Documentation Export**: Export self-contained, offline-ready HTML API documentation with an interactive live playground, real-time requests, syntax-highlighted responses, multi-language snippets (cURL, fetch JS, Python requests), search filtering, environment switching, and dark/light themes.
- **Documented Response Baselines & Auto-Assertions**: Capture live API execution results directly as documented endpoint baselines (`mock_response`) and generate smart JSON assertions (status code, timing, schema keys) with a single click.
- **Published on skills.sh (`beacon-api-workbench`)**: Standardized agent skill published for AI agents across Claude, Cursor, Antigravity, and Codex, installable via `npx skills add nannndev/beacon`.
- **Local Proxy & CORS Fallback**: Dedicated `POST /proxy` endpoint in Beacon backend with automatic fallback in exported HTML documentation, enabling browser playgrounds to test remote APIs that do not emit `Access-Control-Allow-Origin: *` headers, along with instant "Copy as cURL" integration.
- **MCP Response Capturing Tools**: `capture_response_as_baseline` and `generate_assertions_from_baseline` tools added to the Beacon MCP server.

### Improved

- **Sidebar & Header Layout**: Fixed vertical alignment and padding for the endpoint search bar, method filter badges, and action buttons.
- **Export Playground Scrolling**: Implemented max-height constraints with internal scrolling for large payloads and response bodies in exported documentation.

[Compare 0.8.0 → 0.9.0](https://github.com/nannndev/beacon/compare/v0.8.0...v0.9.0)

## [0.8.0] - 2026-10-10

### Added

- **Data-driven runs**: Attach a CSV or JSON file to a run and each request (load modes) or each virtual-user journey (Scenario) takes the next row, with every column exposed as a `{{column}}` template variable. Rows can be fed in order or at random, and a `/datasets/preview` endpoint plus a `--data` CLI flag round out the feature. The file stays in memory for the session and is never written into the project.
- **Per-request transport controls**: The endpoint editor gains per-request timeout, redirect following, TLS verification toggle, and a per-request proxy, so a single endpoint can override the global transport settings.
- **Tabbed endpoint editor**: Open multiple requests in tabs that keep their unsaved drafts, with an unsaved-change guard, send-from-draft, and a save shortcut.

### Improved

- **Redrawn observability**: The Live Monitor and Run History charts were rebuilt for honest per-second throughput, monotone (non-overshooting) lines, a p95 latency reference line, an error-rate panel, and a latency-distribution histogram with p50/p95 markers. Average RPS now reports total attempts over the run duration with a true busiest-second peak.
- **Clearer test-mode dashboard**: Each mode now uses a lucide icon with its accent colour, a one-line behaviour summary under its parameter form, an explicit "select an endpoint" prerequisite hint on the Run button, and — for Fuzz — friendly injection-type labels with an expandable legend.
- **Sturdier scripting sandbox**: Pre-request scripts run in isolated worker processes with AST checks, an import allowlist, and resource limits, instead of worker threads.
- **Fixes**: Rate-probe and soak runs are now paced by an absolute schedule rather than drifting after each send; run-history finalisation, load-run latency units, `ws://` targets, and the dev GraphQL proxy were corrected; and folder-level Scenario "Chain" now honours the configured Scenario settings.
- Landing page refreshed with theme-matched screenshots of the updated dashboards.

[Compare 0.7.0 → 0.8.0](https://github.com/nannndev/beacon/compare/v0.7.0...v0.8.0)

## [0.7.0] - 2026-08-07

### Added

- **GraphQL Support**: First-class GraphQL request type with a dedicated query + variables editor, one-click schema introspection with backend proxy caching (5 min TTL), and a Schema Explorer sidebar with collapsible tree view (Queries, Mutations, Types). Click any field to insert it into the query editor.
- **Pre-request Scripting**: Python sandbox (`beacon.request` and `beacon.environment` API) runs after templating and before dispatch. Supports headers mutation, body injection, variable persistence, HMAC signatures, and 5-second timeout enforcement. Snippet buttons for Timestamp, HMAC-SHA256, and Random ID.
- **Richer Onboarding**: Stats bar (47 endpoints, 36 generators, 9 modes, 3 target types), educational step cards (Build & Send, Add Assertions, Run Load Tests, Chain Scenarios), compact highlight bullets, radial gradient atmosphere, and rotating tips during loading screen.
- **Improved Loading Screen**: Cycling tips (⌘K shortcut, template variables, WebSocket, scenario chaining), animated orbit rings, live connection status indicator with ping animation.

[Compare 0.6.0 → 0.7.0](https://github.com/nannndev/beacon/compare/v0.6.0...v0.7.0)

## [0.6.0] - 2026-08-07

### Added

- **WebSocket Testing**: Third target type (`websocket`) alongside API and Web. Connect to `ws://` and `wss://` endpoints, send text or base64-encoded binary frames, and inspect the response with timing breakdowns. The WebSocketInspector shows connection state, sent/received side-by-side, and parsed JSON or hex output.
- **WebSocket Load Testing**: New `websocket` traffic mode in the run selector. Each worker opens one persistent WebSocket connection and fires N messages, recording per-message latency, throughput, and disconnect counts through the same Live Monitor observability dashboard.
- **Local Project Sharing (Full Release)**: LAN-based project sharing is now complete with pairing codes, host approval flow, device roles (Viewer / Editor), TLS fingerprint verification, teammate presence broadcasting, conflict detection with field-level merge resolution, trusted device reconnect, and revision history.
- **Real-time Teammate Presence**: Editors see what other editors are actively viewing or editing, with live activity badges in the sharing host panel.

[Compare 0.5.0 → 0.6.0](https://github.com/nannndev/beacon/compare/v0.5.0...v0.6.0)

## [0.5.0] - 2026-08-05

### Added

- **API Mocking & Catch-All Mock Server**: Fast local API mock server in FastAPI (`/mock/projects/{project_id}/{path}`) supporting status code configuration, custom headers, body payloads, and real-time dynamic template resolution (`{{uuid}}`, `{{random_email}}`, environment variables).
- **Code Snippet Generator**: Multi-language snippet generator for cURL, JS Fetch, Python Requests, Go HTTP, and Raw HTTP with custom syntax highlighting in the Endpoint Editor.
- **Slack & Discord Webhook Alerting**: Automated test run notification alerts with color-coded status badges and Slack Block Kit integration.
- **Executive HTML & PDF Report Export**: Standalone offline HTML performance reports with embedded SVG sparkline charts, latency percentile cards (`p50`–`max`), outcome distribution bars, and `@media print` layout for one-click PDF generation.
- **Quick cURL Import & Converter Modal**: Live interactive cURL tokenizer dialog to copy/paste requests from browser DevTools directly into Beacon endpoints.
- **Pre-configured Sample Mocks**: Sample projects now come pre-loaded with working mock endpoints out-of-the-box.

[Compare 0.4.10 → 0.5.0](https://github.com/nannndev/beacon/compare/v0.4.10...v0.5.0)

## [0.4.10] - 2026-08-04

### Added

- Live KPI sparklines for attempts, success rate, throughput, average latency,
  P95 latency, and errors, including semantic run-window trend indicators.
- Interactive saved-run charts with crosshairs, exact multi-series tooltips,
  elapsed-time labels, expandable inspection, and shared scales for honest
  baseline-to-candidate comparisons.
- Response outcome visualization with success, rate-limit, error, and retained
  status-code breakdowns.
- A latency distribution histogram for retained history samples.

### Improved

- Run History now uses telemetry cards and compact operational number formats
  instead of exposing raw floating-point values in the run list.
- Live Monitor and Run History screenshots on the landing page now show the
  current observability dashboards using real local test data.

### Fixed

- History comparison lines no longer normalize each run independently. Both
  runs now share the same Y-axis, preventing visually misleading comparisons.

[Compare 0.4.9 → 0.4.10](https://github.com/nannndev/beacon/compare/v0.4.9...v0.4.10)

## [0.4.9] - 2026-08-02

### Added

- Structured authorization on endpoints, folders, and projects, with real
  inheritance: an endpoint set to inherit resolves against its enclosing
  folder and then the project, and can opt out with an explicit "None".
- Bearer, API key, Basic, and custom auth types, each accepting
  `{{variables}}` so credentials stay out of project files.
- Folder-level auth round-trips through Git-backed project YAML, and the CLI
  resolves the same inheritance chain as the desktop app.

### Fixed

- Basic auth is now base64-encoded at request time. It previously sent the
  literal, unencoded string <code v-pre>Basic {{username:password}}</code>, referencing a
  variable name that could never resolve.
- Endpoints set to inherit auth no longer send no credential at all. The
  editor offered the option and reported that auth came from the active
  environment, but no inheritance was implemented anywhere in the backend.
- Concurrent runs no longer lose requests when extractors refresh a token
  mid-run. Adding a variable while another worker resolved its templates
  raised a dictionary-mutation error before the request was counted, so a run
  could report complete success while several percent of its traffic was
  never sent.
- Duplicating an endpoint through the desktop app or MCP now copies its
  authorization along with the rest of the definition.

### Testing

- Route coverage for the `/run`, `/send`, `/scenario`, `/scenario/start`,
  `/stop`, and `/status` lifecycle, which previously had none.
- Behavioral coverage for the ramp, spike, soak, rate-probe, fuzz, and
  benchmark traffic modes; capacity was the only mode under test.
- Regression tests for the extractor race and for every auth type and
  inheritance path.

[Compare 0.4.8 → 0.4.9](https://github.com/nannndev/beacon/compare/v0.4.8...v0.4.9)

## [0.4.8] - 2026-07-30

### Added

- Headless Beacon CLI for validating and running Git-backed projects without opening the desktop app.
- Project, folder, and endpoint execution scopes with environment selection, iterations, retries, retry delays, and fail-fast behavior.
- JSON and JUnit reports, GitHub Actions summaries, safe failure annotations, and meaningful CI exit codes.
- `beacon ci init github` workflow generation with version pinning, repository discovery, secret guidance, dry-run previews, and overwrite protection.
- A complete CLI guide inside Beacon Desktop plus tutorial, concepts, GitHub Actions, and command-reference documentation.
- Standalone Beacon CLI binaries attached to Windows, macOS, and Linux releases and bundled with the desktop app.

### Improved

- CLI runs reuse Beacon's project files, assertions, extractors, templating, environment rules, and local secret overlays.
- The landing page now uses current product screenshots across ten workflows, a compact feature gallery, animated transitions, auto-slide with interaction pause, and reduced-motion support.
- Landing copy now presents Beacon as a local-first API workspace and highlights the CLI and CI workflow in the current release section.

### Security

- CI secrets can be supplied through ignored env files, `BEACON_VAR_*` environment variables, or explicit overrides without writing private values into project YAML.
- GitHub summaries and annotations exclude response bodies and sensitive assertion values.

[Compare 0.4.7 → 0.4.8](https://github.com/nannndev/beacon/compare/v0.4.7...v0.4.8)

## [0.4.7] - 2026-07-29

### Added

- Git-backed project folders with readable YAML for endpoints, folders, environments, assertions, extractors, and test configuration.
- Repository import that opens existing Beacon projects, discovers supported API definitions, or initializes an empty repository safely.
- Built-in Git status, managed-file diff review, commit, fast-forward pull, push, fetch, branch creation, and branch switching.
- Branch comparison with unique commit counts, added, modified, and deleted project files, plus line additions and deletions.

### Improved

- Project Settings now uses a compact responsive layout while keeping Git actions, branch controls, diffs, local sharing, notifications, and project actions within reach.
- Import accepts Beacon, Postman, OpenAPI 3, Swagger 2, Insomnia, HAR, JSON, and YAML from pasted content, files, folders, and repositories.
- Git authentication errors now explain whether to configure an SSH key, credential manager, or HTTPS origin.

### Security

- Private environment values remain in the ignored `.beacon/` overlay; responses, run history, logs, cookies, and generated values remain local.
- Repository inspection never installs dependencies or executes cloned source code.
- Branch switching requires a clean repository and verifies the target branch belongs to the same Beacon project.

[Compare 0.4.6 → 0.4.7](https://github.com/nannndev/beacon/compare/v0.4.6...v0.4.7)

## [0.4.6] - 2026-07-29

### Added

- Multi-format project import for Beacon exports, Postman, OpenAPI 3, Swagger 2, Insomnia, HAR, JSON, and YAML, with the same preview and validation pipeline across Desktop and MCP.
- MCP endpoint search with pagination and endpoint preflight diagnostics for resolved URLs, missing variables, and redacted sensitive headers.
- Focused chart inspection with expandable operations charts and clearer time-range presentation.
- Characterization coverage for the execution core, project importer, and MCP tool contracts.

### Improved

- Split the request engine into focused model, templating, transport, assertion, extraction, and metrics modules while preserving the existing REST and MCP contracts.
- Moved asynchronous endpoint-run lifecycle, history recording, terminal states, and notifications out of the HTTP router into a dedicated coordinator service.
- MCP responses now use context-safe body limits, structured error codes, strict run-parameter validation, and production import normalization.
- Updated the Beacon agent skill with paginated discovery, endpoint preflight, extractor-aware scenarios, safe traffic escalation, and actionable MCP error recovery.

### Fixed

- Imported MCP requests now receive collision-free endpoint and folder IDs instead of creating incomplete tree nodes.
- Creating an endpoint with an unknown MCP folder no longer silently places it at the project root.
- Plain-text cURL request bodies imported through MCP now use the raw payload type instead of being wrapped as JSON.
- Frozen MCP binaries now shut down cleanly after a normal stdio client disconnect without emitting a misleading closed-file traceback.
- Removed the unused duplicate legacy request engine that could drift from the maintained backend implementation.

[Compare 0.4.5 → 0.4.6](https://github.com/nannndev/beacon/compare/v0.4.5...v0.4.6)

## [0.4.5] - 2026-07-28

### Added

- Live Scenario progress for selected API endpoints, Web document requests, and multi-step project journeys.
- Per-step execution states, active virtual-user counts, request progress, throughput, average latency, P95 latency, and recent activity events.
- Structured failure explanations for transport errors, timeouts, HTTP failures, assertion mismatches, missing endpoints, and failure-threshold stops.
- A scrollable activity feed with Follow, Pause, and Jump to latest controls.
- A current-release changelog section on the Beacon landing page.

### Improved

- Scenario controls now distinguish selected-endpoint requests from full project journeys and explain how Web targets measure HTTP document loading rather than browser rendering.
- The Scenario monitor uses previously empty space for useful live signals and keeps up to 100 recent execution events available for inspection.
- Landing-page copy is shorter, more direct, and less formal across the product, sharing, workflow, MCP, desktop, contributor, and support sections.

### Fixed

- Opening the Scenario monitor no longer crashes the React tree because of a conditional Hooks-order violation.
- Desktop development builds now expose the same live Scenario status contract as the frontend after rebuilding the bundled backend sidecar.
- Scenario runs no longer appear to jump directly to Passed while work is still executing when the current backend is installed.

[Compare 0.4.4 → 0.4.5](https://github.com/nannndev/beacon/compare/v0.4.4...v0.4.5)

## [0.4.4] - 2026-07-27

### Added

- Encrypted local project sharing over HTTPS with a persistent per-device identity and visible SHA-256 fingerprint.
- Trusted-device reconnect, stable sharing ports, automatic LAN rediscovery, live revision events, presence, and active endpoint indicators.
- Three-way source merging with automatic non-overlapping merges and per-field conflict resolution.
- Granular sharing activity attribution with device name, device ID, IP address, revision, and safe change summaries.
- Sharing protocol compatibility metadata and clear update-required states for incompatible Beacon versions.

### Improved

- Project sharing now distinguishes connected, offline, access-expired, read-only, conflict, and host-identity-changed states.
- Owners can inspect and manage trusted devices even when a member has no active session.
- Certificate fingerprints are pinned on the same HTTPS connection carrying each request, preventing source transmission when host identity changes.

### Fixed

- Shared projects reconnect after the host restarts without requiring a new pairing code.
- Joined devices can rediscover a trusted host when its LAN address changes.
- Concurrent edits no longer overwrite unrelated teammate changes.

[Compare 0.4.3 → 0.4.4](https://github.com/nannndev/beacon/compare/v0.4.3...v0.4.4)

## [0.4.3] - 2026-07-27

### Fixed

- Windows in-app updates now download completely before Beacon stops its backend sidecar and starts installation.
- The updater explicitly terminates the backend process tree before replacing packaged files, preventing a locked old `backend.exe` from surviving beside a newer frontend.
- Installation failures remain failures and instruct the user to restart before retrying instead of presenting a partially updated app as ready.

[Compare 0.4.2 → 0.4.3](https://github.com/nannndev/beacon/compare/v0.4.2...v0.4.3)

## [0.4.2] - 2026-07-27

### Fixed

- Added an explicit frontend/backend compatibility handshake so an outdated Windows sidecar is reported as a version mismatch instead of a generic `Not Found` error.
- Windows release validation now checks the packaged backend for both Scenario and Sharing routes before publishing an installer.
- Internal Beacon route errors are now distinguished from HTTP 404 responses returned by the API target being tested.

### Added

- Owners can change a connected member between Viewer and Editor or revoke access.
- Members can preserve the latest synchronized snapshot as a private project or leave a shared project.
- The landing page now explains local-first project sharing, device roles, revisioned source, local execution, and private data boundaries.

[Compare 0.4.1 → 0.4.2](https://github.com/nannndev/beacon/compare/v0.4.1...v0.4.2)

## [0.4.1] - 2026-07-27

### Fixed

- Enabled the opt-in LAN sharing host in packaged Windows, macOS, and Linux builds. Version 0.4.0 exposed the sharing controls but only started the listener in debug builds, causing Share and Join to fail in the installed app.

### Security

- Local sharing still requires an expiring pairing code, explicit approval by the project owner, and a Viewer or Editor role. Use it only on a trusted local network while encrypted transport is under development.

[Compare 0.4.0 → 0.4.1](https://github.com/nannndev/beacon/compare/v0.4.0...v0.4.1)

## [0.4.0] - 2026-07-27

### Added

- Local-first project sharing foundation with revisioned SQLite snapshots and project-scoped source synchronization.
- LAN pairing with expiring codes, explicit owner approval, and Viewer or Editor roles.
- Automatic revision polling and Editor mutation sync between paired Beacon devices.
- A dedicated Project Settings screen showing the host address, shared project, revision, connected devices, pending approvals, member role, and connection state.

### Improved

- Project sharing keeps requests, responses, run history, notification credentials, and private environment values on each device.
- Joined projects clearly distinguish read-only Viewer access from editable Editor access.
- Repository language statistics no longer include generated Graphify reports.

### Security

- Public release builds keep insecure LAN hosting disabled while encrypted transport is under development; the current LAN host is available only in desktop debug builds.

[Compare 0.3.9 → 0.4.0](https://github.com/nannndev/beacon/compare/v0.3.9...v0.4.0)

## [0.3.9] - 2026-07-25

### Added

- Cancellable asynchronous Scenario runs with a responsive Stop action and explicit stopped results.
- Separate Scenario actions for one selected API/Web endpoint and the full project journey.
- Beginner-friendly explanations and request estimates for virtual users, iterations, ramp-up, think time, retries, and failure limits.
- A Local Project Sharing technical design covering project-scoped LAN synchronization, revision history, private variables, roles, conflicts, and a cloud-compatible protocol.

### Improved

- Scenario workers now use a bounded pool and interruptible waits so large virtual-user configurations remain controllable.
- The desktop and landing visual systems now use a consistent Electric Blue accent and meaningful request/response trace backgrounds.
- The landing page uses a refined liquid-glass material, updated product screenshots, a current Run History capture, and refreshed feature banners.
- README product images and scenario descriptions now match the current desktop application.

### Fixed

- Stopped Scenario runs no longer report as passed or remain stuck in an incorrect running state.
- Scenario completion now requires every intended step or journey to finish successfully.
- Run status polling now returns the final Scenario result to the desktop UI.

[Compare 0.3.8 → 0.3.9](https://github.com/nannndev/beacon/compare/v0.3.8...v0.3.9)

## [0.3.8] - 2026-07-25

### Fixed

- Scenario runs once again execute the complete project journey in endpoint-list order, preserving authentication and extracted-token steps before protected requests.
- Removed the ambiguous single-endpoint Scenario action that could finish instantly or return `403` after skipping the login step.
- Scenario controls now show the exact project endpoint count; folder-only journeys remain available through each folder's Chain action.

[Compare 0.3.7 → 0.3.8](https://github.com/nannndev/beacon/compare/v0.3.7...v0.3.8)

## [0.3.7] - 2026-07-25

### Added

- Capacity testing that increases traffic until latency, error-rate, or success-rate limits are breached, then reports the last safe throughput.
- Virtual-user Scenario testing with iterations, ramp-up, think time, retries, isolated variables, and beginner-friendly traffic presets.
- An inline Scenario journey monitor showing the running state, elapsed time, execution scope, endpoint path, per-step results, and bottlenecks without a modal.
- Expandable live test charts, richer response-outcome metrics, and focused chart inspection.
- Linux desktop packaging for `.deb` and AppImage alongside Windows and macOS releases.

### Improved

- Test-mode values now persist independently across mode switches and app restarts, with a one-click reset to recommended defaults.
- Scenario actions now clearly distinguish the selected endpoint, the entire project journey, and folder-only chains.
- Response assertions have clearer visual summaries, collapsible JSON keys, and clipboard shortcuts.
- Export and download actions now show progress and completion feedback.
- Run History has improved filtering, details, comparisons, and chart metrics.

### Fixed

- Scenario `Run` no longer silently executes every endpoint while displaying the selected endpoint as its target.
- Endpoint, folder, and project reordering now preserves the dropped order reliably.
- Desktop release validation now verifies Windows, macOS, and Linux artifacts before publishing.

[Compare 0.3.6 → 0.3.7](https://github.com/nannndev/beacon/compare/v0.3.6...v0.3.7)

## [0.3.6] - 2026-07-24

### Improved

- Environments can be duplicated and moved between projects using JSON import/export.
- Sensitive-looking environment values are masked by default and can be revealed individually.
- Endpoint URLs now preview resolved environment variables and call out missing variables before a request is sent.
- Assertions now include common presets, typed expected values, and clearer expected-versus-actual failure messages.
- Endpoints can now be sent once directly from the endpoint list, with the full response inspector shown in place—no editor detour required.
- Response JSON values can be captured into the active environment in one step; Beacon saves the current value immediately and keeps an extractor attached for future sends.
- The environment editor now stays usable on small screens and with long variable lists.

### Fixed

- Aptabase events are now allowed through the Tauri capability used by release builds; development builds also log rejected tracking calls for diagnosis.

[Compare 0.3.5 → 0.3.6](https://github.com/nannndev/beacon/compare/v0.3.5...v0.3.6)

## [0.3.5] - 2026-07-23

### Fixed

- Usage analytics now reliably record from release builds — buffered events are flushed when the app closes, so short sessions are no longer lost.

### Docs

- The download page and release notes now explain the macOS first-run step (clearing Gatekeeper quarantine on the unsigned build).

[Compare 0.3.4 → 0.3.5](https://github.com/nannndev/beacon/compare/v0.3.4...v0.3.5)

## [0.3.4] - 2026-07-22

### Fixed

- Anonymous usage analytics now record on macOS. Events are sent natively instead of from the webview, which macOS was silently blocking; they also carry the correct OS and app version now.
- macOS auto-update is wired up correctly — the update manifest now includes the macOS build.

[Compare 0.3.3 → 0.3.4](https://github.com/nannndev/beacon/compare/v0.3.3...v0.3.4)

## [0.3.3] - 2026-07-22

### Added

- Command palette (Cmd/Ctrl+K) and Cmd/Ctrl+Enter to send a request.
- Copy any request as a ready-to-run `curl` command.
- System theme option that follows your OS.
- Dedicated MCP page with a browser of every tool your AI agent can drive, plus per-client setup cards.
- Anonymous, opt-out usage analytics (no URLs, payloads, or tokens).
- Live latency/throughput chart now shows numeric axes and a stats readout.
- One-click "Download" on the site now fetches the right installer for your OS directly.

### Changed

- Redesigned the update experience as a clear modal (available / downloading / restart), with a lightweight toast for "up to date".
- MCP server can now create and switch projects, and the dashboard reflects endpoints created over MCP without a reload.
- Smoother animations: sliding sidebar, fluid section collapse, page-transition fades.

### Fixed

- Endpoints created via MCP now appear in the dashboard (backend reloads shared state from disk).
- The macOS auto-update artifact is now published, and the release announcement posts to Discord reliably.
- Settings and MCP entry points no longer disappear in non-desktop builds.

[Compare 0.3.2 → 0.3.3](https://github.com/nannndev/beacon/compare/v0.3.2...v0.3.3)

## [0.3.2] - 2026-07-22

### Added

- Per-project Discord notifications: post a run summary to a channel via a webhook, always or only on failure.
- Command palette (Cmd/Ctrl+K) for quick actions, and Cmd/Ctrl+Enter to send a request.
- Copy any request as a ready-to-run `curl` command.
- Global Settings with a System theme option that follows your OS, plus a dedicated MCP page listing every tool your AI agent can drive.
- macOS in-app auto-update (the release now publishes a signed macOS updater artifact).

### Changed

- Live run view no longer freezes at high request rates: updates are batched and the log list is virtualized.
- Run History recovers on its own from transient database locks instead of staying unavailable, and a reset never deletes data (the old database is kept as a timestamped backup).
- Smoother UI: the sidebar now glides open/closed, sections collapse fluidly, and page changes fade.

### Fixed

- Claude Code now detects correctly on the MCP screen (previously always showed "CLI not installed").

[Compare 0.3.1 → 0.3.2](https://github.com/nannndev/beacon/compare/v0.3.1...v0.3.2)

## [0.3.1] - 2026-07-21

### Added

- In-app auto-updater: Beacon checks for new releases on launch and offers a one-click download, install, and relaunch (Windows).
- Native "run finished" OS notifications so long soak, benchmark, and load runs surface their results while Beacon is in the background.
- Shareable run reports: export any run from Run History as a self-contained HTML or Markdown report suitable for handing off as evidence.

[Compare 0.3.0 → 0.3.1](https://github.com/nannndev/beacon/compare/v0.3.0...v0.3.1)

## [0.3.0] - 2026-07-20

### Added

- Web Page targets for HTTP document load testing with safe GET presets.
- Single-send website metadata for TTFB, response size, redirects, content type, and final URL.
- Clear product guidance distinguishing high-rate HTTP page tests from full browser journeys.

### Changed

- Compacted the desktop sidebar into a denser 256px utility rail with clearer project, environment, and run-action hierarchy.
- Replaced native browser confirmations with an accessible in-app modal for destructive actions and multi-endpoint runs.

[Compare 0.2.4 → 0.3.0](https://github.com/nannndev/beacon/compare/v0.2.4...v0.3.0)

## [0.2.4] - 2026-07-19

### Added

- Apple Silicon macOS release as an unsigned `.dmg` alongside the Windows x64 installer.
- A 47-request JSONPlaceholder sample workspace, organized into 21 folders for safe first-run exploration.
- Local SQLite run history with search, status and mode filters, pinning, export, two-run comparison, and interrupted-run recovery.
- GitHub Pages deployment for the documentation site.

### Changed

- Desktop startup now waits for the bundled backend and initial project data before showing the workspace.
- New desktop installs initialize the default sample project consistently instead of rendering an empty or late-loading project.
- Release notes and download guidance now cover both Windows and macOS.

### Fixed

- Fixed the first-run race that could show a load error, then inject the default project after opening the new-endpoint form.
- Fixed **Run All** in Test Mode so the selected mode and request controls are sent with the correct endpoint identifiers.

[Compare 0.2.3 → 0.2.4](https://github.com/nannndev/beacon/compare/v0.2.3...v0.2.4)

## [0.2.3] - 2026-07-19

### Fixed

- Disabled automatic DevTools opening in packaged desktop builds while preserving it for development.

[Compare 0.2.2 → 0.2.3](https://github.com/nannndev/beacon/compare/v0.2.2...v0.2.3)

## [0.2.2] - 2026-07-19

### Added

- Dedicated Contributor Portal and community standards.
- Contributor recognition on the public landing experience.

### Changed

- Expanded Test Mode controls for fixed load, rate, ramp, spike, soak, rate-probe, fuzz, benchmark, and scenario workflows.
- Improved the live monitor with clearer run configuration, latency, throughput, success, error, and rate-limit feedback.

[Compare 0.2.1 → 0.2.2](https://github.com/nannndev/beacon/compare/v0.2.1...v0.2.2)

## [0.2.1] - 2026-07-19

### Added

- Windows x64 NSIS distribution through GitHub Releases.
- Bundled FastAPI backend and MCP server sidecars, so desktop users do not need Python.
- One-click MCP registration for Claude Desktop and Claude Code, plus a reusable stdio configuration snippet.
- Landing-page download flow for the packaged desktop application.

### Changed

- Desktop sidecars are staged to a stable per-user location so MCP registrations survive app updates.
- Configuration writes are serialized and protected by single-instance handling.

[Compare 0.2.0 → 0.2.1](https://github.com/nannndev/beacon/compare/v0.2.0...v0.2.1)

## [0.2.0] - 2026-07-07

### Added

- Single-send request builder and structured response inspector.
- Assertions for status, time, body content, JSON fields, and headers.
- Ordered scenarios with extractors, retries, and continue-on-error controls.
- JSON, form, multipart, and raw request bodies.
- Live latency trends and expanded MCP tools for editing, sending, and running Beacon endpoints.

## [0.1.0] - 2026-07-03

### Added

- Initial React, FastAPI, and Tauri application.
- Projects, environments, nested endpoint collections, import/export, dynamic variables, and concurrent API test execution.

:::
