// Centralized backend calls. All paths are proxied to the FastAPI backend by Vite.
// For desktop builds (Tauri production), we use a full backend URL.
import {
  TestConfig,
  Endpoint,
  ProjectNotifications,
  MonitorResult,
  GatewayProvider,
  GatewayKey,
  GatewayUsage,
  GatewayStats,
  GatewaySettings,
  OAuthAccount,
  OAuthAccountsState,
  OAuthAccountUsage,
  OAuthLoginStart,
  OAuthProviderUsageStats,
  ProjectRevision,
  SharingStatus,
  ProjectFileSyncStatus,
  ProjectGitStatus,
  ProjectGitDiff,
  ProjectGitBranches,
  ProjectGitBranchComparison,
} from '../types'
import { isDesktop } from './platform'
import type { ExportedProjectEnvelope } from './projectExport'
import type {
  HistoryCompareResult,
  HistoryDetail,
  HistoryFilters,
  HistoryHealth,
  HistoryListResponse,
} from '../types/history'

const BACKEND_BASE = (import.meta as any).env?.VITE_BACKEND_URL || ''

// Resolve the backend base URL exactly once and cache it. In the desktop app
// the backend runs on an OS-assigned free port that only the Rust layer knows,
// so we ask it via the `backend_port` command. On the web this resolves to the
// configured VITE_BACKEND_URL, or '' in dev (Vite proxies the relative paths).
let basePromise: Promise<string> | null = null

async function resolveBase(): Promise<string> {
  if (BACKEND_BASE) return BACKEND_BASE
  if (isDesktop()) {
    try {
      const { invoke } = await import('@tauri-apps/api/core')
      const port = await invoke<number>('backend_port')
      return `http://127.0.0.1:${port}`
    } catch {
      return 'http://127.0.0.1:8000'
    }
  }
  // Hosted web build without an explicit backend URL: same-origin default.
  if (import.meta.env.PROD) return 'http://127.0.0.1:8000'
  return '' // dev: relative paths hit the Vite proxy
}

export function getBase(): Promise<string> {
  if (!basePromise) basePromise = resolveBase()
  return basePromise
}

/** WebSocket URL for the live events of one run, mirroring the resolved backend base. */
export async function getWsUrl(runId: string): Promise<string> {
  const base = await getBase()
  const path = `/ws?run_id=${encodeURIComponent(runId)}`
  if (base) return base.replace(/^http/, 'ws') + path
  const proto = location.protocol === 'https:' ? 'wss' : 'ws'
  return `${proto}://${location.host}${path}`
}

async function req<T = any>(url: string, init?: RequestInit): Promise<T> {
  const base = await getBase()
  const res = await fetch(`${base}${url}`, init)
  if (!res.ok) {
    let detail = `HTTP ${res.status}`
    try {
      const body = await res.json()
      // routers use `detail`; the AI gateway uses `message` / `error`
      const msg = body?.detail ?? body?.message ?? body?.error
      if (typeof msg === 'string' && msg) detail = msg
    } catch {
      /* ignore */
    }
    if (res.status === 404 && (url.startsWith('/scenario') || url.startsWith('/sharing') || url.startsWith('/projects/import') || url.startsWith('/projects/file-sync'))) {
      throw new Error('Beacon backend is incompatible with this app version. Fully close Beacon, reopen it, or reinstall the latest release.')
    }
    throw new Error(detail)
  }
  // 204 / empty
  const text = await res.text()
  return (text ? JSON.parse(text) : undefined) as T
}

const jsonInit = (method: string, body?: unknown): RequestInit => ({
  method,
  headers: { 'Content-Type': 'application/json' },
  body: body === undefined ? undefined : JSON.stringify(body),
})

export interface AssertionResult {
  type: string
  op: string
  expected?: unknown
  actual?: unknown
  ok: boolean
  message?: string
}

export interface SendRecord {
  at: number
  test_id: string
  ok: boolean
  status: number
  time_ms: number
  target: string
  method: string
  error: string
  headers?: Record<string, string>
  body: string
}

export interface SendResponse {
  ok: boolean
  error?: string
  status?: number
  reason?: string
  time_ms: number
  size_bytes?: number
  truncated?: boolean
  content_type?: string
  headers?: Record<string, string>
  body?: string
  json?: unknown
  target?: string
  final_url?: string
  redirects?: number
  ttfb_ms?: number
  target_type?: 'api' | 'web' | 'websocket'
  ws_message_type?: string
  ws_sent?: string
  ws_received_type?: string
  ws_raw_bytes?: number
  recv_ms?: number
  phase?: string
  extracted?: string[]
  attempts?: number
  assertions?: AssertionResult[]
  passed?: boolean | null
}

export interface ScenarioStep {
  test_id?: string
  name?: string
  ok: boolean
  success?: boolean
  status?: number
  time_ms?: number
  passed?: boolean | null
  extracted?: string[]
  attempts?: number
  error?: string
  failure?: ScenarioFailure
  successful?: number
  failed?: number
  success_rate?: number
  avg_ms?: number | null
  p95_ms?: number | null
}

export interface ScenarioResult {
  steps: ScenarioStep[]
  passed: boolean
  completed: number
  total: number
  history_id?: string
  virtual_users?: number
  iterations?: number
  total_flows?: number
  completed_flows?: number
  successful_flows?: number
  failed_flows?: number
  success_rate?: number
  duration_ms?: number
  stopped_early?: boolean
  stopped?: boolean
  error?: string
  bottleneck?: { test_id: string; name?: string; p95_ms: number } | null
}

export type ScenarioStepState = 'waiting' | 'running' | 'retrying' | 'passed' | 'failed' | 'skipped' | 'cancelled'

export interface ScenarioFailure {
  kind: 'transport_error' | 'timeout' | 'http_error' | 'assertion_failed' | 'endpoint_missing' | 'failure_threshold' | 'cancelled' | 'unknown'
  message: string
  status?: number
  assertion_failures?: Array<{ message?: string; expected?: unknown; actual?: unknown }>
}

export interface ScenarioLiveStep {
  test_id: string
  name?: string
  method?: string
  state: ScenarioStepState
  attempts: number
  successful: number
  failed: number
  success_rate: number
  avg_ms?: number | null
  p95_ms?: number | null
  last_status?: number | null
  failure?: ScenarioFailure | null
}

export interface ScenarioEvent {
  at_ms: number
  step_index: number
  test_id: string
  name?: string
  method?: string
  user: number
  iteration: number
  state: 'passed' | 'failed'
  status?: number | null
  time_ms?: number | null
  attempts?: number
  extracted?: string[]
  failure?: ScenarioFailure | null
}

export interface ScenarioProgress {
  scope: 'endpoint' | 'journey'
  total_flows: number
  completed_flows: number
  successful_flows: number
  failed_flows: number
  active_users: number
  requests_completed: number
  successful_requests: number
  failed_requests: number
  rate_limited: number
}

export interface ScenarioRunStatus {
  status?: 'running' | 'stopping' | 'stopped' | 'finished' | 'failed'
  result?: ScenarioResult
  progress?: ScenarioProgress
  scenario_steps?: ScenarioLiveStep[]
  recent_events?: ScenarioEvent[]
  failure?: ScenarioFailure | null
}

/** Test data sent with a run. Parsed by the backend; never stored in the project. */
export interface DatasetSpec {
  text: string
  format?: 'csv' | 'json'
  mode?: 'sequential' | 'random'
}

export interface DatasetSummary {
  rows: number
  columns: string[]
  preview: Array<Record<string, string>>
}

export interface ScenarioOptions {
  /** Project and environment to run in; default to the active ones. */
  project_id?: string
  environment_id?: string
  dataset?: DatasetSpec
  continue_on_error?: boolean
  retries?: number
  retry_delay?: number
  virtual_users?: number
  iterations?: number
  ramp_up_s?: number
  think_time_ms?: number
  stop_failure_pct?: number
}

export interface ProjectsResponse {
  current_project_id: string
  projects: any[]
  global_variables: Record<string, string>
}

export interface ImportProjectResponse {
  id: string
  name: string
  imported: {
    tests: number
    environments: number
  }
  format: string
  warnings: string[]
  config: TestConfig
}

export interface ImportPreview {
  format: string
  format_label: string
  summary: {
    name: string
    endpoints: number
    folders: number
    environments: number
    warnings: number
  }
  warnings: string[]
}

export interface LinkedProjectImportResult {
  project_id: string
  project_name: string
  path: string
  cloned_path?: string | null
  missing_private_values: Array<{
    environment_id: string
    environment_name: string
    key: string
  }>
}

export interface RepositoryImportCandidate {
  path: string
  format: string
  format_label: string
  summary: ImportPreview['summary']
  warnings: string[]
}

export type CloneRepositoryResult =
  | ({ mode: 'opened' } & LinkedProjectImportResult)
  | {
      mode: 'inspection_required'
      inspection_mode: 'import_candidates' | 'empty_repository'
      cloned_path: string
      repository_path: string
      repository_name: string
      candidates: RepositoryImportCandidate[]
    }

export const api = {
  getBaseUrl: getBase,
  systemInfo: () => req<{ app_version: string; api_protocol: number; capabilities: string[] }>('/system/info'),
  // Config
  getConfig: () => req<TestConfig>('/config'),

  // Projects
  listProjects: () => req<ProjectsResponse>('/projects'),
  createProject: (name: string, base_url?: string) =>
    req<{ id: string; name: string }>('/projects', jsonInit('POST', { name, base_url })),
  addJsonPlaceholderSample: () =>
    req<{ project_id: string; created: boolean }>(
      '/projects/samples/jsonplaceholder',
      jsonInit('POST'),
    ),
  switchProject: (id: string) => req(`/projects/${id}/switch`, jsonInit('POST')),
  reorderProjects: (project_ids: string[]) => req('/projects/reorder', jsonInit('PUT', { project_ids })),
  renameProject: (id: string, name: string) => req(`/projects/${id}`, jsonInit('PUT', { name })),
  updateNotifications: (id: string, notifications: ProjectNotifications) =>
    req(`/projects/${id}`, jsonInit('PUT', { notifications })),
  monitorStatus: () => req<Record<string, MonitorResult>>('/monitor/status'),
  gatewayProviders: () => req<{ providers: GatewayProvider[] }>('/gateway/admin/providers'),
  gatewayConnect: (id: string, api_key: string, base_url: string) =>
    req<GatewayProvider>(`/gateway/admin/providers/${id}/connect`, jsonInit('POST', { api_key, base_url })),
  gatewayDisconnect: (id: string) => req<GatewayProvider>(`/gateway/admin/providers/${id}/disconnect`, jsonInit('POST')),
  gatewayKeys: () => req<{ keys: GatewayKey[] }>('/gateway/admin/keys'),
  gatewayCreateKey: (
    name: string,
    opts?: { allowed_providers?: string[]; rate_limit_per_min?: number | null },
  ) =>
    req<{ key: GatewayKey & { key: string } }>(
      '/gateway/admin/keys',
      jsonInit('POST', {
        name,
        ...(opts?.allowed_providers?.length ? { allowed_providers: opts.allowed_providers } : {}),
        ...(opts?.rate_limit_per_min ? { rate_limit_per_min: opts.rate_limit_per_min } : {}),
      }),
    ),
  gatewayToggleKey: (id: string) => req<{ key: GatewayKey }>(`/gateway/admin/keys/${id}/toggle`, jsonInit('PATCH', {})),
  gatewayDeleteKey: (id: string) => req(`/gateway/admin/keys/${id}`, jsonInit('DELETE')),
  gatewayCombos: () => req<{ combos: Record<string, string[]> }>('/gateway/admin/combos'),
  gatewaySaveCombo: (name: string, targets: string[]) =>
    req<{ combos: Record<string, string[]> }>(`/gateway/admin/combos/${encodeURIComponent(name)}`, jsonInit('PUT', { targets })),
  gatewayDeleteCombo: (name: string) =>
    req<{ combos: Record<string, string[]> }>(`/gateway/admin/combos/${encodeURIComponent(name)}`, jsonInit('DELETE')),
  gatewayModels: () => req<{ models: { id: string; owned_by: string }[] }>('/gateway/admin/models'),
  gatewayUsage: (limit = 100) => req<{ usage: GatewayUsage[] }>(`/gateway/admin/usage?limit=${limit}`),
  gatewayClearUsage: () => req<{ status: string }>('/gateway/admin/usage', jsonInit('DELETE')),
  gatewayStats: () => req<GatewayStats>('/gateway/admin/stats'),
  gatewaySettings: () => req<{ settings: GatewaySettings }>('/gateway/admin/settings'),
  gatewayUpdateSettings: (body: {
    routing_strategy?: 'ordered' | 'round_robin'
    gemini_oauth_client_id?: string
    gemini_oauth_client_secret?: string
    clear_gemini_secret?: boolean
  }) => req<{ settings: GatewaySettings }>('/gateway/admin/settings', jsonInit('POST', body)),
  gatewayAccounts: () => req<OAuthAccountsState>('/gateway/admin/accounts'),
  gatewayAccountUsage: (fresh = false) =>
    req<{ usage: OAuthAccountUsage[]; summary: Record<string, OAuthProviderUsageStats> }>(
      `/gateway/admin/accounts/usage?fresh=${fresh ? 'true' : 'false'}&tz_offset_min=${-new Date().getTimezoneOffset()}`,
    ),
  gatewayAccountStart: (
    provider: string,
    body?: { account_id?: string; label?: string; gemini_oauth_client_id?: string; gemini_oauth_client_secret?: string },
  ) => req<OAuthLoginStart>(`/gateway/admin/accounts/${encodeURIComponent(provider)}/start`, jsonInit('POST', body || {})),
  gatewayAccountComplete: (
    provider: string,
    body: { session_id: string; callback: string; account_id?: string; label?: string },
  ) => req<OAuthAccountsState & { account: OAuthAccount }>(
    `/gateway/admin/accounts/${encodeURIComponent(provider)}/complete`,
    jsonInit('POST', body),
  ),
  gatewayAccountPoll: (
    provider: string,
    body: { session_id: string; account_id?: string; label?: string },
  ) => req<
    | { status: 'pending'; interval?: number }
    | { status: 'expired'; error?: string }
    | ({ status: 'done'; account: OAuthAccount } & OAuthAccountsState)
  >(`/gateway/admin/accounts/${encodeURIComponent(provider)}/poll`, jsonInit('POST', body)),
  gatewayAccountTest: (provider: string, account_id?: string) =>
    req<{ valid: boolean; latency_ms?: number; email?: string | null; models?: string[]; error?: string }>(
      `/gateway/admin/accounts/${encodeURIComponent(provider)}/test`,
      jsonInit('POST', account_id ? { account_id } : {}),
    ),
  gatewayAccountReorder: (provider: string, account_ids: string[]) =>
    req<OAuthAccountsState>(`/gateway/admin/accounts/${encodeURIComponent(provider)}/reorder`, jsonInit('POST', { account_ids })),
  gatewayAccountDelete: (provider: string, account_id?: string) =>
    req<OAuthAccountsState>(
      `/gateway/admin/accounts/${encodeURIComponent(provider)}${account_id ? `?account_id=${encodeURIComponent(account_id)}` : ''}`,
      jsonInit('DELETE'),
    ),
  testNotification: (id: string, webhook_url: string) =>
    req<{ ok: boolean; error?: string }>(
      `/projects/${id}/notifications/test`,
      jsonInit('POST', { webhook_url }),
    ),
  introspectGraphQL: (targetUrl: string, headers?: Record<string, string>) =>
    req<{ ok: boolean; schema?: any; hash?: string; error?: string; cached?: boolean }>(
      '/graphql/introspect',
      jsonInit('POST', { target_url: targetUrl, headers: headers || {} }),
    ),
  updateProjectItems: (id: string, items: any[]) => req(`/projects/${id}`, jsonInit('PUT', { items })),
  updateEnvironments: (id: string, environments: any[]) =>
    req(`/projects/${id}`, jsonInit('PUT', { environments })),
  deleteProject: (id: string) => req(`/projects/${id}`, jsonInit('DELETE')),
  projectFileSyncStatus: (id: string) => req<ProjectFileSyncStatus>(`/projects/${id}/file-sync`),
  linkProjectFolder: (id: string, path: string) =>
    req<ProjectFileSyncStatus>(`/projects/${id}/file-sync/link`, jsonInit('POST', { path })),
  reloadProjectFolder: (id: string) =>
    req<ProjectFileSyncStatus>(`/projects/${id}/file-sync/reload`, jsonInit('POST')),
  unlinkProjectFolder: (id: string) =>
    req<ProjectFileSyncStatus>(`/projects/${id}/file-sync`, jsonInit('DELETE')),
  projectGitStatus: (id: string) => req<ProjectGitStatus>(`/projects/${id}/git`),
  projectGitBranches: (id: string) => req<ProjectGitBranches>(`/projects/${id}/git/branches`),
  fetchProjectGitBranches: (id: string) => req<ProjectGitBranches>(`/projects/${id}/git/fetch`, jsonInit('POST')),
  compareProjectGitBranch: (id: string, branch: string) => req<ProjectGitBranchComparison>(`/projects/${id}/git/compare`, jsonInit('POST', { branch })),
  createProjectGitBranch: (id: string, name: string) => req<ProjectGitBranches>(`/projects/${id}/git/branches`, jsonInit('POST', { name })),
  switchProjectGitBranch: (id: string, branch: string) => req<ProjectGitBranches>(`/projects/${id}/git/switch`, jsonInit('POST', { branch })),
  initProjectGit: (id: string) => req<ProjectGitStatus>(`/projects/${id}/git/init`, jsonInit('POST')),
  setProjectGitRemote: (id: string, url: string) => req<ProjectGitStatus>(`/projects/${id}/git/remote`, jsonInit('PUT', { url })),
  commitProjectGit: (id: string, message: string) => req<ProjectGitStatus>(`/projects/${id}/git/commit`, jsonInit('POST', { message })),
  pullProjectGit: (id: string) => req<ProjectGitStatus>(`/projects/${id}/git/pull`, jsonInit('POST')),
  pushProjectGit: (id: string) => req<ProjectGitStatus>(`/projects/${id}/git/push`, jsonInit('POST')),
  projectGitDiff: (id: string, scope: 'working' | 'last_commit') =>
    req<ProjectGitDiff>(`/projects/${id}/git/diff?scope=${scope}`),
  projectTemplate: () => req<Record<string, unknown>>('/projects/template'),
  previewProjectImport: (payload: unknown) =>
    req<ImportPreview>('/projects/import/preview', jsonInit('POST', payload)),
  openExistingProjectFolder: (path: string) =>
    req<LinkedProjectImportResult>('/projects/file-sync/open', jsonInit('POST', { path })),
  cloneProjectRepository: (url: string, destination: string) =>
    req<CloneRepositoryResult>('/projects/file-sync/clone', jsonInit('POST', { url, destination })),
  importRepositoryCandidate: (path: string, candidate: string) =>
    req<LinkedProjectImportResult & ImportProjectResponse>(
      '/projects/file-sync/import-candidate',
      jsonInit('POST', { path, candidate }),
    ),
  initializeRepositoryProject: (path: string, name: string) =>
    req<LinkedProjectImportResult>('/projects/file-sync/initialize', jsonInit('POST', { path, name })),
  exportProject: (id: string, includeSecrets = false) =>
    req<ExportedProjectEnvelope>(`/projects/${id}/export?include_secrets=${includeSecrets ? 'true' : 'false'}`),
  importProject: (payload: unknown) =>
    req<ImportProjectResponse>('/projects/import', jsonInit('POST', payload)),

  // Browser code controls sharing through its own local backend. LAN transport
  // credentials never enter the React process.
  sharingStatus: (id: string) => req<SharingStatus>(`/sharing/projects/${id}`),
  enableSharing: (id: string) => req<SharingStatus>(`/sharing/projects/${id}/enable`, jsonInit('POST')),
  disableSharing: (id: string) => req<SharingStatus>(`/sharing/projects/${id}/disable`, jsonInit('POST')),
  sharingRevisions: (id: string, after = 0) =>
    req<{ items: ProjectRevision[] }>(`/sharing/projects/${id}/revisions?after=${after}`),
  refreshPairingCode: (id: string) =>
    req<NonNullable<SharingStatus['host']>>(`/sharing/projects/${id}/pairing-code`, jsonInit('POST')),
  joinLocalProject: (address: string, code: string, device_name: string) =>
    req<{ address: string; request_id: string; status: 'pending'; project_name: string; certificate_fingerprint: string }>(
      '/sharing/join', jsonInit('POST', { address, code, device_name }),
    ),
  localJoinStatus: (address: string, request_id: string) =>
    req<{ status: 'pending' | 'rejected' | 'approved'; project_id?: string; project_name?: string }>(
      '/sharing/join/status', jsonInit('POST', { address, request_id }),
    ),
  decidePairing: (projectId: string, requestId: string, approved: boolean, role: 'viewer' | 'editor') =>
    req(`/sharing/projects/${projectId}/requests/${requestId}/decision`, jsonInit('POST', { approved, role })),
  updateSharingMember: (projectId: string, deviceId: string, role: 'viewer' | 'editor') =>
    req(`/sharing/projects/${projectId}/members/${deviceId}`, jsonInit('PATCH', { role })),
  removeSharingMember: (projectId: string, deviceId: string) =>
    req(`/sharing/projects/${projectId}/members/${deviceId}`, jsonInit('DELETE')),
  duplicateSharedProject: (projectId: string) =>
    req<{ project_id: string; project_name: string }>(`/sharing/projects/${projectId}/duplicate-private`, jsonInit('POST')),
  leaveSharedProject: (projectId: string) =>
    req<{ left: boolean; current_project_id?: string }>(`/sharing/projects/${projectId}/leave`, jsonInit('POST')),
  syncSharedProject: (projectId: string) =>
    req<{ changed: boolean; status: SharingStatus }>(`/sharing/projects/${projectId}/sync`, jsonInit('POST')),
  watchSharedProject: (projectId: string, timeout = 5, presence?: { targetId?: string; targetName?: string; activity?: 'viewing' | 'editing' }) => {
    const params = new URLSearchParams({ timeout: String(timeout) })
    if (presence?.targetId) params.set('active_target_id', presence.targetId)
    if (presence?.targetName) params.set('active_target_name', presence.targetName)
    if (presence?.activity) params.set('activity', presence.activity)
    return req<{ changed: boolean; status: SharingStatus }>(`/sharing/projects/${projectId}/watch?${params}`)
  },
  resolveSharingConflict: (projectId: string, resolution: 'team' | 'mine' | 'merge', choices?: Record<string, 'team' | 'mine'>) =>
    req<{ resolved: boolean; status: SharingStatus }>(`/sharing/projects/${projectId}/conflict/${resolution}`, jsonInit('POST', { choices })),

  // Environments
  createEnvironment: (projectId: string, env: { name: string; base_url: string; variables?: Record<string, string> }) =>
    req(`/projects/${projectId}/environments`, jsonInit('POST', env)),
  switchEnvironment: (projectId: string, envId: string) =>
    req(`/projects/${projectId}/environments/${envId}/switch`, jsonInit('POST')),
  captureEnvironmentVariable: (projectId: string, envId: string, name: string, value: string) =>
    req(`/projects/${projectId}/environments/${envId}/variables/${encodeURIComponent(name)}`, jsonInit('PUT', { value })),

  // Global variables
  saveGlobal: (variables: Record<string, string>) => req('/global', jsonInit('PUT', { variables })),

  // Endpoints
  createTest: (test: Partial<Endpoint>) => req<Endpoint>('/tests', jsonInit('POST', test)),
  // Single synchronous send — returns the full response for inspection.
  sendOnce: (testId: string, opts?: { project_id?: string; environment_id?: string; retries?: number; retry_delay?: number; draft?: Record<string, unknown> }) =>
    req<SendResponse>('/send', jsonInit('POST', { test_id: testId, ...opts })),
  listSends: (testId: string) =>
    req<{ items: SendRecord[] }>(`/sends?test_id=${encodeURIComponent(testId)}`),
  oauthStart: (body: { auth_url: string; token_url: string; client_id: string; client_secret?: string; scope?: string; token_var?: string }) =>
    req<{ id: string; url: string }>('/oauth/start', jsonInit('POST', body)),
  oauthFinish: (id: string) =>
    req<{ ok: boolean; token_var: string; expires_in?: number | null }>(`/oauth/finish/${id}`, jsonInit('POST')),
  // Run endpoints in order as one flow (chaining); variables carry between steps.
  runScenario: (testIds: string[], opts?: ScenarioOptions) =>
    req<ScenarioResult>('/scenario', jsonInit('POST', { test_ids: testIds, ...opts })),
  startScenario: (testIds: string[], opts?: ScenarioOptions) =>
    req<{ run_id: string; mode: 'scenario' }>('/scenario/start', jsonInit('POST', { test_ids: testIds, ...opts })),
  updateTest: (id: string, test: Partial<Endpoint>) => req<Endpoint>(`/tests/${id}`, jsonInit('PUT', test)),
  deleteTest: (id: string) => req(`/tests/${id}`, jsonInit('DELETE')),
  duplicateTest: (id: string) => req<Endpoint>(`/tests/${id}/duplicate`, jsonInit('POST')),

  // Runs
  // payload can be a plain RunConfig (load mode default) or any mode-specific dict
  previewDataset: (text: string, format?: 'csv' | 'json') =>
    req<DatasetSummary>('/datasets/preview', jsonInit('POST', { text, format })),
  startRun: (payload: Record<string, unknown>) =>
    req<{ run_id: string; mode: string; history_id: string | null }>('/run', jsonInit('POST', payload)),
  stopRun: (runId: string) => req(`/stop/${runId}`, jsonInit('POST')),
  getStatus: (runId: string) => req<ScenarioRunStatus>(`/status/${runId}`),

  // Run history
  listHistory: (filters: HistoryFilters = {}) => {
    const query = new URLSearchParams()
    Object.entries(filters).forEach(([key, value]) => {
      if (value !== undefined && value !== null && value !== '') {
        query.set(key, String(value))
      }
    })
    const suffix = query.toString() ? `?${query}` : ''
    return req<HistoryListResponse>(`/history${suffix}`)
  },
  historyDetail: (id: string) => req<HistoryDetail>(`/history/${id}`),
  compareHistory: (baselineId: string, candidateId: string) =>
    req<HistoryCompareResult>(
      '/history/compare',
      jsonInit('POST', { baseline_id: baselineId, candidate_id: candidateId }),
    ),
  updateHistory: (id: string, changes: { label?: string; is_pinned?: boolean }) =>
    req<HistoryDetail>(`/history/${id}`, jsonInit('PATCH', changes)),
  deleteHistory: (id: string) => req(`/history/${id}`, jsonInit('DELETE')),
  exportHistory: (id: string) => req<Record<string, unknown>>(`/history/${id}/export`),
  // Fetch a rendered, self-contained run report as raw text (html or markdown).
  reportHistory: async (id: string, format: 'html' | 'md' = 'html'): Promise<string> => {
    const base = await getBase()
    const res = await fetch(`${base}/history/${id}/report?format=${format}`)
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    return res.text()
  },
  createHistoryGroup: (payload: Record<string, unknown>) =>
    req<{ history_id: string }>('/history/groups', jsonInit('POST', payload)),
  finishHistoryGroup: (id: string, status: 'stopped' | 'failed') =>
    req(`/history/${id}/finish`, jsonInit('POST', { status })),
  historyHealth: () => req<HistoryHealth>('/history/health'),
  rebuildHistory: (confirm: string) =>
    req('/history/rebuild', jsonInit('POST', { confirm })),

  // GitHub PAT + Repo / Project Code Summarizer
  githubStatus: () => req<GitHubStatus>('/github/status'),
  githubConnect: (token: string, api_base?: string) =>
    req<GitHubStatus>('/github/connect', jsonInit('POST', { token, ...(api_base ? { api_base } : {}) })),
  githubDisconnect: () => req<{ status: string; connected: boolean }>('/github/disconnect', jsonInit('POST', {})),
  githubRepos: (q = '', per_page = 50) =>
    req<{ repos: GitHubRepoSummary[] }>(
      `/github/repos?per_page=${per_page}${q ? `&q=${encodeURIComponent(q)}` : ''}`,
    ),
  githubSummarizeRepo: (repo: string, branch?: string, use_ai = true) =>
    req<CodeSummaryResult>('/github/summarize', jsonInit('POST', { repo, ...(branch ? { branch } : {}), use_ai })),
  summarizeLocalCode: (path: string, use_ai = true) =>
    req<CodeSummaryResult>('/projects/summarize-code', jsonInit('POST', { path, use_ai })),
  generateCodeCollection: (payload: {
    name: string
    base_url: string
    project_id?: string
    endpoints: DiscoveredEndpoint[]
  }) =>
    req<{ status: string; project_id: string; endpoints_added: number }>('/github/generate-collection', jsonInit('POST', payload)),

  // Security Audit Engine (beacon-sec)
  secListTasks: () => req<{ tasks: SecTask[] }>('/sec/tasks'),
  secCreateTask: (payload: {
    name?: string
    goal: string
    target_url: string
    scope?: Partial<SecTargetScope>
    run_immediately?: boolean
  }) => req<{ task: SecTask }>('/sec/tasks', jsonInit('POST', payload)),
  secTaskGraph: (taskId: string) =>
    req<{ task: SecTask; assets: SecAssetNode[]; explorations: SecExplorationNode[]; anchors: SecAnchorEdge[] }>(
      `/sec/tasks/${encodeURIComponent(taskId)}/graph`,
    ),
  secTaskAudit: (taskId: string) =>
    req<{ audit: SecAuditEntry[] }>(`/sec/tasks/${encodeURIComponent(taskId)}/audit`),
  secEvidenceBlob: async (hash: string): Promise<string> => {
    const base = await getBase()
    const res = await fetch(`${base}/sec/evidence/${encodeURIComponent(hash)}`)
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    return res.text()
  },
  secStopTask: (taskId: string) =>
    req<{ status: string }>(`/sec/tasks/${encodeURIComponent(taskId)}/stop`, jsonInit('POST', {})),
  secDeleteTask: (taskId: string) =>
    req<{ status: string }>(`/sec/tasks/${encodeURIComponent(taskId)}`, jsonInit('DELETE')),
  secIngestRecon: (taskId: string, content: string, format = 'auto') =>
    req<{ format_detected: string; assets_added: number; findings_added: number }>(
      `/sec/tasks/${encodeURIComponent(taskId)}/ingest`,
      jsonInit('POST', { content, format }),
    ),
  secNotifyFindings: (webhook_url: string, task_id?: string) =>
    req<{ status: string; http_status: number; findings_count: number }>(
      '/sec/findings/notify',
      jsonInit('POST', { webhook_url, ...(task_id ? { task_id } : {}) }),
    ),
  secListFindings: (taskId?: string) =>
    req<{ findings: SecFinding[] }>(`/sec/findings${taskId ? `?task_id=${encodeURIComponent(taskId)}` : ''}`),
  secUpdateFindingStatus: (id: string, status: string) =>
    req<{ status: string }>(`/sec/findings/${encodeURIComponent(id)}`, jsonInit('PATCH', { status })),
  secRetestFinding: (id: string) =>
    req<{ status: string; http_status: number; response_bytes: number }>(
      `/sec/findings/${encodeURIComponent(id)}/retest`,
      jsonInit('POST', {}),
    ),
  secExportFindings: async (format: 'md' | 'csv' = 'md', taskId?: string): Promise<string> => {
    const base = await getBase()
    const qs = new URLSearchParams({ format })
    if (taskId) qs.set('task_id', taskId)
    const res = await fetch(`${base}/sec/findings/export?${qs}`)
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    return res.text()
  },
  secListApprovals: (taskId?: string, status?: string) => {
    const qs = new URLSearchParams()
    if (taskId) qs.set('task_id', taskId)
    if (status) qs.set('status', status)
    const suffix = qs.toString() ? `?${qs}` : ''
    return req<{ approvals: SecApprovalRequest[] }>(`/sec/approvals${suffix}`)
  },
  secDecideApproval: (id: string, decision: 'approved' | 'denied') =>
    req<{ status: string }>(`/sec/approvals/${encodeURIComponent(id)}/decide`, jsonInit('POST', { decision })),

  // Capture Proxy & Rewrite Rules (beacon-proxy)
  proxyStatus: () =>
    req<{ running: boolean; addr: string | null; mitm_enabled?: boolean; ca_cert_url?: string; ca_cert_path?: string }>('/proxy/capture/status'),
  proxyStart: (port = 8888, mitm = true, allow_lan = false) =>
    req<{ running: boolean; addr: string; mitm_enabled: boolean; allow_lan: boolean }>(
      '/proxy/capture/start',
      jsonInit('POST', { port, mitm, allow_lan }),
    ),
  proxyTest: () =>
    req<{ status: string; http_status: number; target: string; proxy: string }>('/proxy/capture/test', jsonInit('POST', {})),
  proxyCaDownloadUrl: async (): Promise<string> => `${await getBase()}/proxy/ca.crt`,
  proxyStop: () => req<{ running: boolean; stopped: boolean }>('/proxy/capture/stop', jsonInit('POST', {})),
  proxyExchanges: (params?: { host?: string; method?: string; q?: string; limit?: number }) => {
    const qs = new URLSearchParams()
    if (params?.host) qs.set('host', params.host)
    if (params?.method) qs.set('method', params.method)
    if (params?.q) qs.set('q', params.q)
    if (params?.limit) qs.set('limit', String(params.limit))
    const suffix = qs.toString() ? `?${qs}` : ''
    return req<{ exchanges: ProxyExchangeSummary[] }>(`/proxy/capture/exchanges${suffix}`)
  },
  proxySearchBodies: (q: string, limit = 100) =>
    req<{ exchanges: ProxyExchangeSummary[] }>(`/proxy/capture/search?q=${encodeURIComponent(q)}&limit=${limit}`),
  proxySocks5Status: () => req<{ running: boolean; addr: string | null; connections: number }>('/proxy/socks5/status'),
  proxySocks5Start: (port = 1080) => req<{ running: boolean; addr: string }>('/proxy/socks5/start', jsonInit('POST', { port })),
  proxySocks5Stop: () => req<{ running: boolean; stopped: boolean }>('/proxy/socks5/stop', jsonInit('POST', {})),
  proxyExchangeDetail: (id: string) => req<ProxyExchangeDetail>(`/proxy/capture/exchanges/${encodeURIComponent(id)}`),
  proxyClearExchanges: () => req<{ status: string }>('/proxy/capture/exchanges', jsonInit('DELETE')),
  proxyReplayExchange: (id: string) =>
    req<{ replay_id: string; status: number; duration_ms: number; headers: Record<string, string>; body: string }>(
      `/proxy/capture/exchanges/${encodeURIComponent(id)}/replay`,
      jsonInit('POST', {}),
    ),
  proxyExportHar: (limit = 200) => req<Record<string, unknown>>(`/proxy/capture/export/har?limit=${limit}`),
  proxyListRules: () => req<{ rules: ProxyRewriteRule[] }>('/proxy/rules'),
  proxyCreateRule: (rule: Omit<ProxyRewriteRule, 'id'>) =>
    req<{ rule: ProxyRewriteRule }>('/proxy/rules', jsonInit('POST', { ...rule, id: 0 })),
  proxyUpdateRule: (id: number, rule: ProxyRewriteRule) =>
    req<{ rule: ProxyRewriteRule }>(`/proxy/rules/${id}`, jsonInit('PUT', rule)),
  proxyDeleteRule: (id: number) => req<{ status: string }>(`/proxy/rules/${id}`, jsonInit('DELETE')),
}

export interface GitHubStatus {
  connected: boolean
  login?: string | null
  name?: string | null
  avatar_url?: string | null
  html_url?: string | null
  scopes: string[]
  api_base?: string | null
  connected_at?: string | null
}

export interface GitHubRepoSummary {
  full_name: string
  name: string
  owner: string
  private: boolean
  description?: string | null
  language?: string | null
  default_branch: string
  html_url: string
  updated_at?: string | null
  stargazers_count: number
}

export interface DiscoveredEndpoint {
  id: string
  name: string
  method: string
  path: string
  folder: string
  source_file: string
  description: string
  auth_hint?: string | null
  sample_body?: string | null
  selected: boolean
}

export interface CodeSummaryResult {
  source_type: string
  source_label: string
  suggested_name: string
  branch?: string | null
  default_base_url: string
  frameworks: string[]
  auth_summary: string
  summary_markdown: string
  ai_enhanced: boolean
  spec_files: string[]
  files_scanned: number
  folders: string[]
  endpoints: DiscoveredEndpoint[]
}

export interface SecTargetScope {
  allowed_hosts: string[]
  denied_hosts: string[]
  block_private_ips: boolean
  confirm_mutations: boolean
}

export interface SecTask {
  id: string
  name: string
  goal: string
  target_url: string
  status: string
  scope: SecTargetScope
  summary: string
  turns_used: number
  tokens_used: number
  created_at: string
  updated_at: string
}

export interface SecAssetNode {
  id: string
  task_id: string
  kind: string
  key: string
  label: string
  metadata: Record<string, unknown>
  discovered_at: string
}

export interface SecExplorationNode {
  id: string
  task_id: string
  parent_id?: string | null
  intent: string
  action: string
  status: string
  outcome: string
  created_at: string
}

export interface SecAnchorEdge {
  exploration_id: string
  asset_id: string
  relation: string
}

export interface SecEvidenceReceipt {
  id: string
  finding_id: string
  method: string
  url: string
  status_code: number
  request_headers?: Record<string, string>
  request_body_hash?: string | null
  response_headers?: Record<string, string>
  response_body_hash?: string | null
  quote: string
  captured_at: string
}

export interface SecAuditEntry {
  id: number
  task_id: string
  ts: number
  tool: string
  action: string
  reason: string
  target: string
}

export interface SecFinding {
  id: string
  task_id: string
  name: string
  vuln_class: string
  severity: string
  status: string
  summary: string
  evidence: string
  remediation: string
  target_url: string
  receipts: SecEvidenceReceipt[]
  created_at: string
}

export interface SecApprovalRequest {
  id: string
  task_id: string
  tool: string
  method: string
  target_url: string
  reason: string
  status: string
  created_at: string
  decided_at?: string | null
}

export interface ProxyExchangeSummary {
  id: string
  ts: number
  host: string
  method: string
  url: string
  status: number
  content_type: string
  req_len: number
  resp_len: number
  duration_ms: number
  rewritten: boolean
}

export interface ProxyRewriteTrace {
  rule_id: number
  rule_name: string
  phase: 'request' | 'response'
  applied: boolean
  actions_run: string[]
}

export interface ProxyExchangeDetail {
  summary: ProxyExchangeSummary
  req_headers: Record<string, string>
  req_body: string
  resp_headers: Record<string, string>
  resp_body: string
  rewrites: ProxyRewriteTrace[]
}

export interface ProxyRewriteRule {
  id: number
  name: string
  enabled: boolean
  phase: 'request' | 'response'
  priority: number
  matchers: {
    methods?: string[]
    host?: string
    url_regex?: string
    status?: string[]
  }
  actions: Array<{
    type: string
    name?: string
    regex?: string
    value?: string
    sensitive?: boolean
  }>
  note?: string
}
