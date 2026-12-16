import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  Activity,
  ArrowLeft,
  Check,
  Copy,
  Download,
  FileCode2,
  FolderKanban,
  GitFork,
  Globe,
  Loader2,
  Play,
  Plus,
  Radio,
  RefreshCw,
  RotateCw,
  Search,
  Send,
  ShieldAlert,
  ShieldCheck,
  SlidersHorizontal,
  Square,
  Terminal,
  Trash2,
  Upload,
  Waypoints,
} from 'lucide-react'
import { Button } from '../components/ui/button'
import { Input } from '../components/ui/input'
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '../components/ui/dialog'
import { toast } from '../components/ui/toast'
import {
  api,
  type ProxyExchangeDetail,
  type ProxyExchangeSummary,
  type ProxyRewriteRule,
  type SecAnchorEdge,
  type SecApprovalRequest,
  type SecAssetNode,
  type SecAuditEntry,
  type SecEvidenceReceipt,
  type SecExplorationNode,
  type SecFinding,
  type SecTask,
} from '../lib/api'
import type { EndpointTest, Project } from '../types'

interface Props {
  onBack: () => void
  defaultTargetUrl?: string
  projects?: Project[]
  currentProjectId?: string
  currentEndpoints?: EndpointTest[]
}

type MainTab = 'audits' | 'findings' | 'proxy'
type AuditSubTab = 'graph' | 'details' | 'audit' | 'ingest'
type ProxySubTab = 'traffic' | 'rules'

const GOAL_PRESETS = [
  {
    id: 'baseline',
    label: 'Full API Baseline',
    goal: 'Audit HTTP security headers, CORS origin policy, OpenAPI/Swagger exposure, .env leaks, and GraphQL endpoints',
  },
  {
    id: 'cors-auth',
    label: 'Auth & CORS Hardening',
    goal: 'Verify CORS origin reflection, credentials handling, authentication boundaries, and error leakage',
  },
  {
    id: 'exposure',
    label: 'Exposure & Misconfig',
    goal: 'Detect exposed dotfiles, debug/spec endpoints, permissive headers, and public metadata surfaces',
  },
] as const

const SEV_BADGE: Record<string, string> = {
  critical: 'bg-red-500/15 text-red-400 border-red-500/35',
  high: 'bg-orange-500/15 text-orange-400 border-orange-500/35',
  medium: 'bg-amber-500/15 text-amber-400 border-amber-500/35',
  low: 'bg-sky-500/15 text-sky-400 border-sky-500/35',
  info: 'bg-muted text-muted-foreground border-border',
}

const METHOD_BADGE: Record<string, string> = {
  GET: 'text-emerald-400',
  POST: 'text-sky-400',
  PUT: 'text-amber-400',
  PATCH: 'text-violet-400',
  DELETE: 'text-red-400',
}

function hostFromUrl(raw: string): string {
  try {
    return new URL(raw).hostname
  } catch {
    return ''
  }
}

export function SecurityPage({
  onBack,
  defaultTargetUrl = '',
  projects = [],
  currentProjectId = '',
  currentEndpoints = [],
}: Props) {
  const [tab, setTab] = useState<MainTab>('audits')
  const [auditSubTab, setAuditSubTab] = useState<AuditSubTab>('graph')
  const [proxySubTab, setProxySubTab] = useState<ProxySubTab>('traffic')
  const [error, setError] = useState('')

  // New Audit Dialog state (Project Picker vs Custom URL)
  const [showNewAudit, setShowNewAudit] = useState(false)
  const [targetSource, setTargetSource] = useState<'project' | 'custom'>(projects.length > 0 ? 'project' : 'custom')
  const [pickedProjectId, setPickedProjectId] = useState(currentProjectId || projects[0]?.id || '')
  const [pickedEnvId, setPickedEnvId] = useState('')
  const [pickedEndpointUrl, setPickedEndpointUrl] = useState('')
  const [customUrl, setCustomUrl] = useState(defaultTargetUrl || 'http://localhost:8000')
  const [goalPreset, setGoalPreset] = useState<string>('baseline')
  const [customGoal, setCustomGoal] = useState<string>(GOAL_PRESETS[0].goal)
  const [allowedHosts, setAllowedHosts] = useState('')
  const [confirmMutations, setConfirmMutations] = useState(false)
  const [blockPrivateIps, setBlockPrivateIps] = useState(false)
  const [creatingTask, setCreatingTask] = useState(false)

  // Webhook notify dialog
  const [showNotifyDialog, setShowNotifyDialog] = useState(false)
  const [webhookUrl, setWebhookUrl] = useState('')
  const [notifying, setNotifying] = useState(false)

  // Audits & Graphs state
  const [tasks, setTasks] = useState<SecTask[]>([])
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null)
  const [taskAssets, setTaskAssets] = useState<SecAssetNode[]>([])
  const [taskExplorations, setTaskExplorations] = useState<SecExplorationNode[]>([])
  const [taskAnchors, setTaskAnchors] = useState<SecAnchorEdge[]>([])
  const [taskAudit, setTaskAudit] = useState<SecAuditEntry[]>([])
  const [approvals, setApprovals] = useState<SecApprovalRequest[]>([])
  const [reconInput, setReconInput] = useState('')
  const [ingesting, setIngesting] = useState(false)

  // Findings state
  const [findings, setFindings] = useState<SecFinding[]>([])
  const [sevFilter, setSevFilter] = useState<string>('all')
  const [selectedFindingId, setSelectedFindingId] = useState<string | null>(null)
  const [retestingId, setRetestingId] = useState<string | null>(null)
  const [exporting, setExporting] = useState(false)
  const [inspectedReceipt, setInspectedReceipt] = useState<{ receipt: SecEvidenceReceipt; body: string } | null>(null)

  // Proxy state
  const [proxyRunning, setProxyRunning] = useState(false)
  const [proxyAddr, setProxyAddr] = useState<string | null>(null)
  const [proxyPort, setProxyPort] = useState('8888')
  const [mitmEnabled, setMitmEnabled] = useState(true)
  const [allowLan, setAllowLan] = useState(false)
  const [caCertPath, setCaCertPath] = useState('')
  const [testingProxy, setTestingProxy] = useState(false)
  const [showProxySetup, setShowProxySetup] = useState(false)
  const [copiedKey, setCopiedKey] = useState<string | null>(null)
  const [socksRunning, setSocksRunning] = useState(false)
  const [socksAddr, setSocksAddr] = useState<string | null>(null)
  const [socksConns, setSocksConns] = useState(0)
  const [exchanges, setExchanges] = useState<ProxyExchangeSummary[]>([])
  const [exchangeSearch, setExchangeSearch] = useState('')
  const [selectedExchange, setSelectedExchange] = useState<ProxyExchangeDetail | null>(null)
  const [replayingId, setReplayingId] = useState<string | null>(null)
  const [rules, setRules] = useState<ProxyRewriteRule[]>([])
  const [showAddRule, setShowAddRule] = useState(false)
  const [ruleName, setRuleName] = useState('')
  const [rulePhase, setRulePhase] = useState<'request' | 'response'>('request')
  const [ruleHost, setRuleHost] = useState('')
  const [ruleActionType, setRuleActionType] = useState('set_header')
  const [ruleHeaderName, setRuleHeaderName] = useState('X-Beacon-Proxy')
  const [ruleValue, setRuleValue] = useState('1')

  const pickedProject = useMemo(
    () => projects.find((p) => p.id === pickedProjectId) || projects[0] || null,
    [projects, pickedProjectId],
  )

  useEffect(() => {
    if (!pickedProject) return
    const nextEnv =
      pickedProject.environments?.find((e) => e.id === pickedProject.current_environment_id) ||
      pickedProject.environments?.[0]
    setPickedEnvId(nextEnv?.id || '')
    setPickedEndpointUrl('')
  }, [pickedProject?.id])

  const pickedEnv = useMemo(
    () => pickedProject?.environments?.find((e) => e.id === pickedEnvId) || pickedProject?.environments?.[0] || null,
    [pickedProject, pickedEnvId],
  )

  const resolvedTargetUrl = useMemo(() => {
    if (targetSource === 'custom') return customUrl.trim()
    if (pickedEndpointUrl.trim()) {
      const ep = pickedEndpointUrl.trim()
      if (ep.startsWith('http://') || ep.startsWith('https://')) return ep
      const base = (pickedEnv?.base_url || defaultTargetUrl || '').replace(/\/$/, '')
      return base ? `${base}${ep.startsWith('/') ? ep : `/${ep}`}` : ep
    }
    return (pickedEnv?.base_url || defaultTargetUrl || '').trim()
  }, [targetSource, customUrl, pickedEndpointUrl, pickedEnv, defaultTargetUrl])

  const loadTasksAndFindings = useCallback(async () => {
    try {
      const [tRes, fRes, aRes] = await Promise.all([
        api.secListTasks(),
        api.secListFindings(),
        api.secListApprovals(undefined, 'pending'),
      ])
      const nextTasks = tRes.tasks || []
      const nextFindings = fRes.findings || []
      setTasks(nextTasks)
      setFindings(nextFindings)
      setApprovals(aRes.approvals || [])
      setSelectedTaskId((prev) => (prev && nextTasks.some((t) => t.id === prev) ? prev : nextTasks[0]?.id || null))
      setSelectedFindingId((prev) =>
        prev && nextFindings.some((f) => f.id === prev) ? prev : nextFindings[0]?.id || null,
      )
      setError('')
    } catch (e: any) {
      setError(e?.message || 'Failed to load security state')
    }
  }, [])

  const loadGraph = useCallback(async (taskId: string) => {
    try {
      const [res, auditRes] = await Promise.all([
        api.secTaskGraph(taskId),
        api.secTaskAudit(taskId).catch(() => ({ audit: [] })),
      ])
      setTaskAssets(res.assets || [])
      setTaskExplorations(res.explorations || [])
      setTaskAnchors(res.anchors || [])
      setTaskAudit(auditRes.audit || [])
    } catch {
      // ignore transient error
    }
  }, [])

  const loadProxy = useCallback(async () => {
    try {
      const [st, ex, r, s5] = await Promise.all([
        api.proxyStatus(),
        exchangeSearch.trim()
          ? api.proxySearchBodies(exchangeSearch.trim(), 150)
          : api.proxyExchanges({ limit: 150 }),
        api.proxyListRules(),
        api.proxySocks5Status().catch(() => ({ running: false, addr: null, connections: 0 })),
      ])
      setProxyRunning(st.running)
      setProxyAddr(st.addr)
      if (typeof st.mitm_enabled === 'boolean') setMitmEnabled(st.mitm_enabled)
      if (st.ca_cert_path) setCaCertPath(st.ca_cert_path)
      setExchanges(ex.exchanges || [])
      setRules(r.rules || [])
      setSocksRunning(s5.running)
      setSocksAddr(s5.addr)
      setSocksConns(s5.connections || 0)
    } catch (e: any) {
      setError(e?.message || 'Failed to load proxy state')
    }
  }, [exchangeSearch])

  useEffect(() => {
    void loadTasksAndFindings()
    void loadProxy()
  }, [loadTasksAndFindings, loadProxy])

  useEffect(() => {
    if (selectedTaskId) void loadGraph(selectedTaskId)
  }, [selectedTaskId, loadGraph])

  useEffect(() => {
    const hasRunning = tasks.some((t) => t.status === 'running' || t.status === 'queued')
    if (!hasRunning) return
    const timer = window.setInterval(() => {
      void loadTasksAndFindings()
      if (selectedTaskId) void loadGraph(selectedTaskId)
    }, 1500)
    return () => window.clearInterval(timer)
  }, [tasks, selectedTaskId, loadTasksAndFindings, loadGraph])

  // Auto-refresh captured traffic while proxy is active
  useEffect(() => {
    if (tab !== 'proxy' || !proxyRunning) return
    const timer = window.setInterval(() => {
      void loadProxy()
    }, 2000)
    return () => window.clearInterval(timer)
  }, [tab, proxyRunning, loadProxy])

  const handleCreateTask = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!resolvedTargetUrl || !customGoal.trim()) return
    setCreatingTask(true)
    setError('')
    try {
      const parsedHosts = allowedHosts
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
      const autoHost = hostFromUrl(resolvedTargetUrl)
      const finalHosts = parsedHosts.length > 0 ? parsedHosts : autoHost ? [autoHost] : []
      const labelName =
        targetSource === 'project' && pickedProject
          ? `${pickedProject.name}${pickedEnv ? ` (${pickedEnv.name})` : ''}`
          : resolvedTargetUrl

      const res = await api.secCreateTask({
        name: labelName,
        target_url: resolvedTargetUrl,
        goal: customGoal.trim(),
        scope: {
          allowed_hosts: finalHosts,
          confirm_mutations: confirmMutations,
          block_private_ips: blockPrivateIps,
        },
        run_immediately: true,
      })
      setSelectedTaskId(res.task.id)
      setShowNewAudit(false)
      setTab('audits')
      toast.success('Security audit started')
      await loadTasksAndFindings()
    } catch (err: any) {
      setError(err?.message || 'Could not start security audit')
    } finally {
      setCreatingTask(false)
    }
  }

  const handleExportReport = async (format: 'md' | 'csv') => {
    setExporting(true)
    try {
      const text = await api.secExportFindings(format)
      const blob = new Blob([text], { type: format === 'csv' ? 'text/csv' : 'text/markdown' })
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = `beacon-security-findings.${format}`
      a.click()
      URL.revokeObjectURL(url)
      toast.success(`Exported ${format.toUpperCase()} report`)
    } catch (err: any) {
      toast.error(err?.message || 'Export failed')
    } finally {
      setExporting(false)
    }
  }

  const handleToggleProxy = async () => {
    setError('')
    try {
      if (proxyRunning) {
        await api.proxyStop()
        toast.success('Capture proxy stopped')
      } else {
        await api.proxyStart(Number(proxyPort) || 8888, mitmEnabled, allowLan)
        toast.success(`Capture proxy listening on :${Number(proxyPort) || 8888}`)
      }
      await loadProxy()
    } catch (err: any) {
      toast.error(err?.message || 'Proxy toggle failed')
    }
  }

  const handleTestProxy = async () => {
    setTestingProxy(true)
    try {
      const res = await api.proxyTest()
      toast.success(`Captured test request → HTTP ${res.http_status}`)
      await loadProxy()
    } catch (err: any) {
      toast.error(err?.message || 'Proxy test failed')
    } finally {
      setTestingProxy(false)
    }
  }

  const copySnippet = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text)
      setCopiedKey(key)
      toast.success('Copied to clipboard')
      window.setTimeout(() => setCopiedKey((c) => (c === key ? null : c)), 1500)
    } catch {
      toast.error('Copy failed')
    }
  }

  const handleCreateRule = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!ruleName.trim()) return
    try {
      await api.proxyCreateRule({
        name: ruleName.trim(),
        enabled: true,
        phase: rulePhase,
        priority: 10,
        matchers: ruleHost.trim() ? { host: ruleHost.trim() } : {},
        actions: [{ type: ruleActionType, name: ruleHeaderName.trim(), value: ruleValue }],
        note: '',
      })
      setRuleName('')
      setShowAddRule(false)
      toast.success('Rewrite rule saved')
      await loadProxy()
    } catch (err: any) {
      toast.error(err?.message || 'Could not save rewrite rule')
    }
  }

  const selectedTask = tasks.find((t) => t.id === selectedTaskId) || null
  const filteredFindings = useMemo(
    () => (sevFilter === 'all' ? findings : findings.filter((f) => f.severity.toLowerCase() === sevFilter)),
    [findings, sevFilter],
  )
  const selectedFinding = filteredFindings.find((f) => f.id === selectedFindingId) || filteredFindings[0] || null
  const sevCounts = useMemo(
    () =>
      findings.reduce<Record<string, number>>((acc, f) => {
        const k = (f.severity || 'info').toLowerCase()
        acc[k] = (acc[k] || 0) + 1
        return acc
      }, {}),
    [findings],
  )

  return (
    <div className="h-screen flex flex-col bg-background text-foreground overflow-hidden">
      {/* Top Header — matches Beacon GatewayPage chrome */}
      <header className="shrink-0 border-b border-border bg-background/95 backdrop-blur px-4 sm:px-6 py-3 flex items-center justify-between gap-3">
        <div className="flex items-center gap-3 min-w-0">
          <Button variant="ghost" size="sm" onClick={onBack} className="h-8 px-2.5 gap-1.5 text-xs">
            <ArrowLeft className="w-3.5 h-3.5" /> Workspace
          </Button>
          <div className="h-4 w-px bg-border" />
          <div className="flex items-center gap-2.5 min-w-0">
            <span className="w-8 h-8 rounded-lg border border-emerald-500/30 bg-emerald-500/10 flex items-center justify-center shrink-0">
              <ShieldCheck className="w-4 h-4 text-emerald-500" />
            </span>
            <div className="min-w-0">
              <h1 className="font-semibold text-sm leading-tight truncate">Security &amp; Capture Proxy</h1>
              <p className="text-[11px] text-muted-foreground truncate">
                Scoped API audits, evidence receipts, and local MITM / SOCKS5 traffic capture
              </p>
            </div>
          </div>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <div className="hidden md:flex items-center gap-4 px-3 py-1 rounded-lg border border-border bg-card/60 text-[11px]">
            <div className="flex items-center gap-1.5">
              <span className="text-muted-foreground">Audits</span>
              <span className="font-mono font-semibold">{tasks.length}</span>
            </div>
            <div className="h-3 w-px bg-border" />
            <div className="flex items-center gap-1.5">
              <span className="text-muted-foreground">Findings</span>
              <span className="font-mono font-semibold">{findings.length}</span>
            </div>
            <div className="h-3 w-px bg-border" />
            <div className="flex items-center gap-1.5">
              <span className={`w-1.5 h-1.5 rounded-full ${proxyRunning ? 'bg-emerald-500 animate-pulse' : 'bg-muted-foreground/40'}`} />
              <span className="font-mono text-muted-foreground">{proxyRunning ? proxyAddr : 'Proxy off'}</span>
            </div>
          </div>

          <Button
            variant="ghost"
            size="icon"
            onClick={() => {
              void loadTasksAndFindings()
              void loadProxy()
            }}
            className="h-8 w-8"
            title="Refresh"
          >
            <RefreshCw className="w-3.5 h-3.5" />
          </Button>
          <Button
            size="sm"
            onClick={() => setShowNewAudit(true)}
            className="h-8 px-3 text-xs gap-1.5 bg-emerald-600 hover:bg-emerald-500 text-white active:scale-[0.98] transition-all"
          >
            <Plus className="w-3.5 h-3.5" /> New Audit
          </Button>
        </div>
      </header>

      {/* Clean Underline Tab Bar */}
      <nav className="shrink-0 border-b border-border px-4 sm:px-6 flex items-center justify-between gap-4 bg-background">
        <div className="flex items-center gap-1">
          {(
            [
              { id: 'audits', label: 'Audits & Graphs', icon: Waypoints, badge: tasks.length },
              { id: 'findings', label: 'Findings', icon: ShieldAlert, badge: findings.length },
              { id: 'proxy', label: 'Capture Proxy', icon: Activity, badge: exchanges.length, live: proxyRunning },
            ] as const
          ).map((item) => {
            const Icon = item.icon
            const active = tab === item.id
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setTab(item.id)}
                className={`relative px-3.5 py-2.5 text-xs font-medium flex items-center gap-2 transition-colors ${
                  active ? 'text-foreground' : 'text-muted-foreground hover:text-foreground'
                }`}
              >
                <Icon className={`w-3.5 h-3.5 ${active ? 'text-emerald-500' : ''}`} />
                <span>{item.label}</span>
                {item.badge > 0 && (
                  <span className="px-1.5 py-0.2 rounded-full text-[10px] font-mono bg-muted text-muted-foreground">
                    {item.badge}
                  </span>
                )}
                {'live' in item && item.live && <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse" />}
                {active && <span className="absolute inset-x-2 bottom-0 h-0.5 rounded-full bg-emerald-500" />}
              </button>
            )
          })}
        </div>

        {approvals.length > 0 && (
          <button
            type="button"
            onClick={() => setTab('audits')}
            className="my-1 px-2.5 py-1 rounded-full border border-amber-500/40 bg-amber-500/10 text-[11px] font-medium text-amber-400 flex items-center gap-1.5"
          >
            <Radio className="w-3 h-3 animate-pulse" />
            {approvals.length} approval{approvals.length > 1 ? 's' : ''} waiting
          </button>
        )}
      </nav>

      {error && (
        <div className="shrink-0 mx-4 sm:mx-6 mt-3 rounded-lg border border-destructive/40 bg-destructive/10 px-3.5 py-2 text-xs text-destructive flex items-center justify-between">
          <span>{error}</span>
          <button type="button" onClick={() => setError('')} className="text-[11px] underline">Dismiss</button>
        </div>
      )}

      {/* Main Content Area */}
      <div className="flex-1 min-h-0 flex flex-col overflow-hidden">
        {/* TAB 1: AUDITS & LINKED GRAPHS */}
        {tab === 'audits' && (
          <div className="flex-1 min-h-0 flex flex-col">
            {approvals.length > 0 && (
              <div className="shrink-0 border-b border-amber-500/30 bg-amber-500/10 px-4 sm:px-6 py-2.5 space-y-2">
                <div className="text-[11px] font-semibold uppercase tracking-wider text-amber-400">
                  Human-in-the-Loop Approval Required ({approvals.length})
                </div>
                <div className="flex flex-wrap gap-2">
                  {approvals.map((ap) => (
                    <div key={ap.id} className="rounded-lg border border-border bg-background/90 px-3 py-1.5 flex items-center gap-3 text-xs">
                      <span className="font-mono font-semibold text-amber-400">{ap.method}</span>
                      <span className="font-mono truncate max-w-xs">{ap.target_url}</span>
                      <div className="flex items-center gap-1.5">
                        <Button
                          size="sm"
                          onClick={async () => {
                            await api.secDecideApproval(ap.id, 'approved')
                            await loadTasksAndFindings()
                          }}
                          className="h-6 px-2.5 text-[11px] bg-emerald-600 hover:bg-emerald-500 text-white"
                        >
                          Approve
                        </Button>
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={async () => {
                            await api.secDecideApproval(ap.id, 'denied')
                            await loadTasksAndFindings()
                          }}
                          className="h-6 px-2.5 text-[11px]"
                        >
                          Deny
                        </Button>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}

            <div className="flex-1 min-h-0 grid grid-cols-1 lg:grid-cols-[300px_1fr]">
              {/* Left Master List: Audit Runs */}
              <aside className="border-r border-border flex flex-col min-h-0 bg-card/30">
                <div className="px-4 py-2.5 border-b border-border flex items-center justify-between">
                  <span className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                    Audit Runs
                  </span>
                  <button
                    type="button"
                    onClick={() => setShowNewAudit(true)}
                    className="text-[11px] text-emerald-500 hover:text-emerald-400 font-medium flex items-center gap-1"
                  >
                    <Plus className="w-3 h-3" /> New
                  </button>
                </div>
                <div className="flex-1 overflow-y-auto divide-y divide-border/50">
                  {tasks.length === 0 ? (
                    <div className="p-6 text-center space-y-3">
                      <ShieldCheck className="w-7 h-7 mx-auto text-muted-foreground/50" />
                      <div className="space-y-1">
                        <div className="text-xs font-medium">No security audits yet</div>
                        <p className="text-[11px] text-muted-foreground">
                          Pick one of your Beacon projects or any authorized URL to run a scoped audit.
                        </p>
                      </div>
                      <Button size="sm" onClick={() => setShowNewAudit(true)} className="h-8 text-xs gap-1.5 bg-emerald-600 hover:bg-emerald-500 text-white">
                        <Play className="w-3 h-3" /> Start First Audit
                      </Button>
                    </div>
                  ) : (
                    tasks.map((t) => {
                      const active = selectedTaskId === t.id
                      return (
                        <button
                          key={t.id}
                          type="button"
                          onClick={() => setSelectedTaskId(t.id)}
                          className={`w-full px-4 py-3 text-left transition-colors ${
                            active ? 'bg-emerald-500/10 border-l-2 border-l-emerald-500' : 'hover:bg-muted/40'
                          }`}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-xs font-semibold truncate">{t.name || t.target_url}</span>
                            <span
                              className={`px-1.5 py-0.5 rounded text-[9.5px] font-mono uppercase shrink-0 ${
                                t.status === 'running'
                                  ? 'bg-emerald-500/15 text-emerald-400'
                                  : t.status === 'failed'
                                    ? 'bg-red-500/15 text-red-400'
                                    : 'bg-muted text-muted-foreground'
                              }`}
                            >
                              {t.status}
                            </span>
                          </div>
                          <div className="text-[10.5px] font-mono text-muted-foreground truncate mt-0.5">
                            {t.target_url}
                          </div>
                          <div className="text-[10.5px] text-muted-foreground truncate mt-1">{t.goal}</div>
                        </button>
                      )
                    })
                  )}
                </div>
              </aside>

              {/* Right Detail Pane */}
              <section className="flex-1 min-h-0 flex flex-col overflow-hidden">
                {selectedTask ? (
                  <>
                    <div className="shrink-0 px-6 py-4 border-b border-border flex flex-wrap items-start justify-between gap-3">
                      <div className="min-w-0">
                        <div className="flex items-center gap-2">
                          <h2 className="text-sm font-semibold truncate">{selectedTask.name || selectedTask.target_url}</h2>
                          <span className="text-[11px] font-mono text-muted-foreground">
                            {selectedTask.turns_used} probes · {selectedTask.tokens_used} tok
                          </span>
                        </div>
                        <div className="text-xs font-mono text-emerald-500/90 mt-0.5 truncate">{selectedTask.target_url}</div>
                        <p className="text-xs text-muted-foreground mt-1.5 max-w-2xl">
                          {selectedTask.summary || selectedTask.goal}
                        </p>
                      </div>
                      <div className="flex items-center gap-2 shrink-0">
                        {(selectedTask.status === 'running' || selectedTask.status === 'queued') && (
                          <Button
                            size="sm"
                            variant="destructive"
                            onClick={async () => {
                              await api.secStopTask(selectedTask.id)
                              await loadTasksAndFindings()
                            }}
                            className="h-7 text-xs gap-1"
                          >
                            <Square className="w-3 h-3" /> Stop
                          </Button>
                        )}
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={async () => {
                            await api.secDeleteTask(selectedTask.id)
                            setSelectedTaskId(null)
                            await loadTasksAndFindings()
                          }}
                          className="h-7 px-2.5 text-xs text-muted-foreground hover:text-destructive gap-1"
                        >
                          <Trash2 className="w-3 h-3" /> Delete
                        </Button>
                      </div>
                    </div>

                    {/* Sub-tabs inside Task Detail */}
                    <div className="shrink-0 px-6 py-2 border-b border-border bg-muted/15 flex items-center gap-1">
                      {(
                        [
                          { id: 'graph', label: `Linked Graph (${taskAnchors.length})` },
                          { id: 'details', label: `Assets (${taskAssets.length}) & Probes (${taskExplorations.length})` },
                          { id: 'audit', label: `Guard Audit Log (${taskAudit.length})` },
                          { id: 'ingest', label: 'Ingest Recon' },
                        ] as const
                      ).map((st) => (
                        <button
                          key={st.id}
                          type="button"
                          onClick={() => setAuditSubTab(st.id)}
                          className={`px-3 py-1 rounded-lg text-xs font-medium transition-colors ${
                            auditSubTab === st.id
                              ? 'bg-background text-foreground shadow-xs border border-border'
                              : 'text-muted-foreground hover:text-foreground'
                          }`}
                        >
                          {st.label}
                        </button>
                      ))}
                    </div>

                    <div className="flex-1 overflow-y-auto p-6">
                      {auditSubTab === 'graph' && (
                        <div className="rounded-xl border border-border bg-card/50 p-4">
                          {taskAssets.length === 0 && taskExplorations.length === 0 ? (
                            <div className="py-12 text-center text-xs text-muted-foreground">
                              Waiting for probes to map assets and explorations…
                            </div>
                          ) : (
                            <LinkedGraphSvg assets={taskAssets} explorations={taskExplorations} anchors={taskAnchors} />
                          )}
                        </div>
                      )}

                      {auditSubTab === 'details' && (
                        <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
                          <div className="rounded-xl border border-border bg-card/50 overflow-hidden">
                            <div className="px-4 py-2.5 border-b border-border text-[11px] font-semibold uppercase tracking-wider text-muted-foreground flex items-center gap-1.5">
                              <GitFork className="w-3.5 h-3.5 text-emerald-500" /> Discovered Assets ({taskAssets.length})
                            </div>
                            <div className="divide-y divide-border/50 max-h-[420px] overflow-y-auto">
                              {taskAssets.map((a) => (
                                <div key={a.id} className="px-4 py-2.5 text-xs flex items-center gap-2">
                                  <span className="px-1.5 py-0.5 rounded bg-emerald-500/10 text-emerald-400 font-mono text-[10px] uppercase shrink-0">
                                    {a.kind}
                                  </span>
                                  <span className="font-mono truncate">{a.label}</span>
                                </div>
                              ))}
                            </div>
                          </div>

                          <div className="rounded-xl border border-border bg-card/50 overflow-hidden">
                            <div className="px-4 py-2.5 border-b border-border text-[11px] font-semibold uppercase tracking-wider text-muted-foreground flex items-center gap-1.5">
                              <Waypoints className="w-3.5 h-3.5 text-sky-400" /> Exploration Probes ({taskExplorations.length})
                            </div>
                            <div className="divide-y divide-border/50 max-h-[420px] overflow-y-auto">
                              {taskExplorations.map((ex) => (
                                <div key={ex.id} className="px-4 py-2.5 text-xs space-y-0.5">
                                  <div className="flex items-center justify-between gap-2">
                                    <span className="font-medium truncate">{ex.intent}</span>
                                    <span className="font-mono text-[10px] uppercase text-muted-foreground shrink-0">{ex.status}</span>
                                  </div>
                                  <div className="text-[11px] font-mono text-muted-foreground truncate">{ex.outcome}</div>
                                </div>
                              ))}
                            </div>
                          </div>
                        </div>
                      )}

                      {auditSubTab === 'audit' && (
                        <div className="rounded-xl border border-border bg-card/50 overflow-hidden">
                          {taskAudit.length === 0 ? (
                            <div className="p-8 text-center text-xs text-muted-foreground">No guard decisions logged for this task yet.</div>
                          ) : (
                            <div className="divide-y divide-border/50 font-mono text-xs">
                              {taskAudit.map((entry) => (
                                <div key={entry.id} className="px-4 py-2 flex items-center gap-3">
                                  <span
                                    className={`px-2 py-0.5 rounded text-[10px] uppercase shrink-0 ${
                                      entry.action === 'allow'
                                        ? 'bg-emerald-500/15 text-emerald-400'
                                        : entry.action === 'confirm'
                                          ? 'bg-amber-500/15 text-amber-400'
                                          : 'bg-red-500/15 text-red-400'
                                    }`}
                                  >
                                    {entry.action}
                                  </span>
                                  <span className="truncate flex-1">{entry.target}</span>
                                  {entry.reason && <span className="text-muted-foreground text-[11px] truncate max-w-xs">{entry.reason}</span>}
                                </div>
                              ))}
                            </div>
                          )}
                        </div>
                      )}

                      {auditSubTab === 'ingest' && (
                        <div className="max-w-2xl rounded-xl border border-border bg-card/50 p-4 space-y-3">
                          <div>
                            <div className="text-xs font-semibold">Ingest External Recon / Scanner Output</div>
                            <p className="text-[11px] text-muted-foreground mt-0.5">
                              Paste Nuclei JSONL, Subfinder subdomains, Nmap grepable lines, or URL lists to merge directly into this task&apos;s Asset Graph and Findings.
                            </p>
                          </div>
                          <textarea
                            rows={6}
                            value={reconInput}
                            onChange={(e) => setReconInput(e.target.value)}
                            placeholder="https://api.example.com/v1/admin&#10;api.example.com&#10;{&quot;template-id&quot;:&quot;exposed-git&quot;,&quot;matched-at&quot;:&quot;...&quot;,&quot;info&quot;:{&quot;name&quot;:&quot;...&quot;,&quot;severity&quot;:&quot;medium&quot;}}"
                            className="w-full rounded-lg border border-border bg-background p-3 text-xs font-mono outline-none focus:ring-1 focus:ring-emerald-500/50"
                          />
                          <div className="flex justify-end">
                            <Button
                              size="sm"
                              disabled={!reconInput.trim() || ingesting}
                              onClick={async () => {
                                setIngesting(true)
                                try {
                                  const r = await api.secIngestRecon(selectedTask.id, reconInput)
                                  toast.success(`Ingested (${r.format_detected}): +${r.assets_added} assets, +${r.findings_added} findings`)
                                  setReconInput('')
                                  await loadTasksAndFindings()
                                  await loadGraph(selectedTask.id)
                                  setAuditSubTab('details')
                                } catch (err: any) {
                                  toast.error(err?.message || 'Recon ingest failed')
                                } finally {
                                  setIngesting(false)
                                }
                              }}
                              className="h-8 text-xs gap-1.5 bg-emerald-600 hover:bg-emerald-500 text-white"
                            >
                              <Upload className="w-3.5 h-3.5" />
                              {ingesting ? 'Ingesting…' : 'Ingest into Graph'}
                            </Button>
                          </div>
                        </div>
                      )}
                    </div>
                  </>
                ) : (
                  <div className="flex-1 flex flex-col items-center justify-center p-8 text-center space-y-3">
                    <Waypoints className="w-8 h-8 text-muted-foreground/40" />
                    <div className="text-sm font-medium">Select an audit run or start a new one</div>
                    <p className="text-xs text-muted-foreground max-w-sm">
                      Choose any Beacon project environment to run scoped security probes and inspect its Asset &amp; Exploration graphs.
                    </p>
                    <Button size="sm" onClick={() => setShowNewAudit(true)} className="h-8 text-xs gap-1.5 bg-emerald-600 hover:bg-emerald-500 text-white">
                      <Plus className="w-3.5 h-3.5" /> New Security Audit
                    </Button>
                  </div>
                )}
              </section>
            </div>
          </div>
        )}

        {/* TAB 2: FINDINGS & REPORTS (Master-Detail Split Pane) */}
        {tab === 'findings' && (
          <div className="flex-1 min-h-0 flex flex-col">
            <div className="shrink-0 px-4 sm:px-6 py-2.5 border-b border-border flex flex-wrap items-center justify-between gap-2 bg-muted/15">
              <div className="flex flex-wrap items-center gap-1.5">
                {(['all', 'critical', 'high', 'medium', 'low', 'info'] as const).map((sev) => {
                  const active = sevFilter === sev
                  const count = sev === 'all' ? findings.length : sevCounts[sev] || 0
                  return (
                    <button
                      key={sev}
                      type="button"
                      onClick={() => setSevFilter(sev)}
                      className={`px-2.5 py-1 rounded-lg text-[11px] font-medium capitalize transition-colors border ${
                        active
                          ? 'bg-foreground text-background border-foreground'
                          : 'bg-background text-muted-foreground border-border hover:text-foreground'
                      }`}
                    >
                      {sev} ({count})
                    </button>
                  )
                })}
              </div>
              <div className="flex items-center gap-2">
                <Button variant="outline" size="sm" onClick={() => setShowNotifyDialog(true)} className="h-7 text-xs gap-1.5">
                  <Send className="w-3 h-3" /> Notify Webhook
                </Button>
                <Button variant="outline" size="sm" disabled={exporting} onClick={() => void handleExportReport('md')} className="h-7 text-xs gap-1.5">
                  <Download className="w-3 h-3" /> Markdown
                </Button>
                <Button variant="outline" size="sm" disabled={exporting} onClick={() => void handleExportReport('csv')} className="h-7 text-xs gap-1.5">
                  <Download className="w-3 h-3" /> CSV
                </Button>
              </div>
            </div>

            <div className="flex-1 min-h-0 grid grid-cols-1 lg:grid-cols-[360px_1fr]">
              <aside className="border-r border-border overflow-y-auto divide-y divide-border/50 bg-card/30">
                {filteredFindings.length === 0 ? (
                  <div className="p-8 text-center text-xs text-muted-foreground">No matching findings.</div>
                ) : (
                  filteredFindings.map((f) => {
                    const active = selectedFinding?.id === f.id
                    return (
                      <button
                        key={f.id}
                        type="button"
                        onClick={() => {
                          setSelectedFindingId(f.id)
                          setInspectedReceipt(null)
                        }}
                        className={`w-full px-4 py-3 text-left transition-colors ${
                          active ? 'bg-emerald-500/10 border-l-2 border-l-emerald-500' : 'hover:bg-muted/40'
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className={`px-1.5 py-0.5 rounded border text-[9.5px] font-semibold uppercase ${SEV_BADGE[f.severity.toLowerCase()] || SEV_BADGE.info}`}>
                            {f.severity}
                          </span>
                          <span className="text-[10px] font-mono text-muted-foreground uppercase">{f.status}</span>
                        </div>
                        <div className="text-xs font-semibold mt-1.5 truncate">{f.name}</div>
                        <div className="text-[10.5px] font-mono text-muted-foreground truncate mt-0.5">{f.target_url}</div>
                      </button>
                    )
                  })
                )}
              </aside>

              <section className="overflow-y-auto p-6">
                {selectedFinding ? (
                  <div className="max-w-3xl space-y-5">
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div className="space-y-1">
                        <div className="flex items-center gap-2">
                          <span className={`px-2 py-0.5 rounded border text-[10px] font-semibold uppercase ${SEV_BADGE[selectedFinding.severity.toLowerCase()] || SEV_BADGE.info}`}>
                            {selectedFinding.severity}
                          </span>
                          {selectedFinding.vuln_class && (
                            <span className="text-xs font-mono text-muted-foreground">{selectedFinding.vuln_class}</span>
                          )}
                        </div>
                        <h2 className="text-base font-semibold">{selectedFinding.name}</h2>
                        <div className="text-xs font-mono text-emerald-500/90 break-all">{selectedFinding.target_url}</div>
                      </div>

                      <div className="flex items-center gap-2">
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={retestingId === selectedFinding.id}
                          onClick={async () => {
                            setRetestingId(selectedFinding.id)
                            try {
                              const r = await api.secRetestFinding(selectedFinding.id)
                              toast.success(`Retested → HTTP ${r.http_status}`)
                              await loadTasksAndFindings()
                            } catch (err: any) {
                              toast.error(err?.message || 'Retest failed')
                            } finally {
                              setRetestingId(null)
                            }
                          }}
                          className="h-8 text-xs gap-1.5"
                        >
                          <RotateCw className={`w-3.5 h-3.5 ${retestingId === selectedFinding.id ? 'animate-spin' : ''}`} />
                          Retest
                        </Button>
                        <select
                          value={selectedFinding.status}
                          onChange={async (e) => {
                            await api.secUpdateFindingStatus(selectedFinding.id, e.target.value)
                            await loadTasksAndFindings()
                          }}
                          className="h-8 rounded-lg border border-border bg-background px-2.5 text-xs"
                        >
                          {['open', 'confirmed', 'retested', 'false_positive', 'fixed'].map((s) => (
                            <option key={s} value={s}>{s}</option>
                          ))}
                        </select>
                      </div>
                    </div>

                    {selectedFinding.summary && (
                      <div className="space-y-1">
                        <div className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">Summary</div>
                        <p className="text-xs leading-relaxed text-foreground/90">{selectedFinding.summary}</p>
                      </div>
                    )}

                    {selectedFinding.evidence && (
                      <div className="space-y-1.5">
                        <div className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">Evidence</div>
                        <pre className="rounded-xl border border-border bg-muted/40 p-3 text-xs font-mono overflow-x-auto">
                          {selectedFinding.evidence}
                        </pre>
                      </div>
                    )}

                    {selectedFinding.remediation && (
                      <div className="space-y-1">
                        <div className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">Remediation</div>
                        <p className="text-xs leading-relaxed text-muted-foreground">{selectedFinding.remediation}</p>
                      </div>
                    )}

                    {selectedFinding.receipts.length > 0 && (
                      <div className="space-y-2">
                        <div className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                          Captured HTTP Receipts ({selectedFinding.receipts.length})
                        </div>
                        <div className="flex flex-wrap gap-2">
                          {selectedFinding.receipts.map((r) => (
                            <button
                              key={r.id}
                              type="button"
                              onClick={async () => {
                                let body = ''
                                if (r.response_body_hash) {
                                  body = await api.secEvidenceBlob(r.response_body_hash).catch(() => '(blob unavailable)')
                                }
                                setInspectedReceipt({ receipt: r, body })
                              }}
                              className={`px-2.5 py-1.5 rounded-lg border font-mono text-xs transition-colors ${
                                inspectedReceipt?.receipt.id === r.id
                                  ? 'border-emerald-500/50 bg-emerald-500/10 text-emerald-400'
                                  : 'border-border bg-card hover:bg-muted/50'
                              }`}
                            >
                              {r.method} {r.url} → {r.status_code}
                            </button>
                          ))}
                        </div>

                        {inspectedReceipt && (
                          <div className="rounded-xl border border-border bg-card p-3.5 space-y-2.5 font-mono text-[11px]">
                            <div className="flex items-center justify-between">
                              <span className="font-semibold">
                                {inspectedReceipt.receipt.method} {inspectedReceipt.receipt.url} ({inspectedReceipt.receipt.status_code})
                              </span>
                              <button type="button" onClick={() => setInspectedReceipt(null)} className="text-muted-foreground hover:text-foreground">
                                Close
                              </button>
                            </div>
                            {inspectedReceipt.receipt.response_headers && (
                              <pre className="rounded-lg bg-muted/40 p-2.5 max-h-40 overflow-auto">
                                {Object.entries(inspectedReceipt.receipt.response_headers)
                                  .map(([k, v]) => `${k}: ${v}`)
                                  .join('\n')}
                              </pre>
                            )}
                            {inspectedReceipt.body && (
                              <pre className="rounded-lg bg-muted/40 p-2.5 max-h-52 overflow-auto">
                                {inspectedReceipt.body.slice(0, 4000)}
                              </pre>
                            )}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                ) : (
                  <div className="h-full flex items-center justify-center text-xs text-muted-foreground">
                    Select a finding to inspect its evidence and HTTP receipts.
                  </div>
                )}
              </section>
            </div>
          </div>
        )}

        {/* TAB 3: CAPTURE PROXY & REWRITE RULES */}
        {tab === 'proxy' && (
          <div className="flex-1 min-h-0 flex flex-col">
            <div className="shrink-0 px-4 sm:px-6 py-2.5 border-b border-border flex flex-wrap items-center justify-between gap-3 bg-muted/15">
              <div className="flex flex-wrap items-center gap-2">
                <Input
                  value={proxyPort}
                  onChange={(e) => setProxyPort(e.target.value)}
                  disabled={proxyRunning}
                  className="w-20 h-8 text-xs font-mono"
                />
                <label className="inline-flex items-center gap-1.5 px-1.5 text-xs text-muted-foreground cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={mitmEnabled}
                    disabled={proxyRunning}
                    onChange={(e) => setMitmEnabled(e.target.checked)}
                    className="accent-emerald-500"
                  />
                  <span>HTTPS MITM</span>
                </label>
                <label className="inline-flex items-center gap-1.5 px-1.5 text-xs text-muted-foreground cursor-pointer select-none" title="Bind 0.0.0.0 so iPhone/Android on same Wi-Fi can connect">
                  <input
                    type="checkbox"
                    checked={allowLan}
                    disabled={proxyRunning}
                    onChange={(e) => setAllowLan(e.target.checked)}
                    className="accent-emerald-500"
                  />
                  <span>LAN</span>
                </label>
                <Button
                  size="sm"
                  variant={proxyRunning ? 'destructive' : 'default'}
                  onClick={handleToggleProxy}
                  className={`h-8 text-xs gap-1.5 ${!proxyRunning ? 'bg-emerald-600 hover:bg-emerald-500 text-white' : ''}`}
                >
                  {proxyRunning ? <><Square className="w-3 h-3" /> Stop Proxy</> : <><Play className="w-3 h-3" /> Start Proxy</>}
                </Button>
                {proxyRunning && (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={testingProxy}
                    onClick={() => void handleTestProxy()}
                    className="h-8 text-xs gap-1.5 border-emerald-500/40 text-emerald-400 hover:bg-emerald-500/10"
                  >
                    {testingProxy ? <Loader2 className="w-3 h-3 animate-spin" /> : <Radio className="w-3 h-3" />}
                    Test Capture
                  </Button>
                )}
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => setShowProxySetup(true)}
                  className="h-8 text-xs gap-1.5"
                >
                  <Terminal className="w-3 h-3" /> Setup &amp; CA
                </Button>
                <Button
                  variant={socksRunning ? 'secondary' : 'outline'}
                  size="sm"
                  onClick={async () => {
                    if (socksRunning) await api.proxySocks5Stop()
                    else await api.proxySocks5Start(1080)
                    await loadProxy()
                  }}
                  className="h-8 text-xs"
                >
                  {socksRunning ? `SOCKS5 ${socksAddr} (${socksConns})` : 'SOCKS5 :1080'}
                </Button>
              </div>

              <div className="flex items-center gap-2">
                <div className="inline-flex rounded-lg border border-border bg-background p-0.5 text-xs">
                  <button
                    type="button"
                    onClick={() => setProxySubTab('traffic')}
                    className={`px-2.5 py-1 rounded-md font-medium ${proxySubTab === 'traffic' ? 'bg-muted text-foreground' : 'text-muted-foreground'}`}
                  >
                    Live Traffic ({exchanges.length})
                  </button>
                  <button
                    type="button"
                    onClick={() => setProxySubTab('rules')}
                    className={`px-2.5 py-1 rounded-md font-medium ${proxySubTab === 'rules' ? 'bg-muted text-foreground' : 'text-muted-foreground'}`}
                  >
                    Rewrite Rules ({rules.length})
                  </button>
                </div>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={async () => window.open(await api.proxyCaDownloadUrl(), '_blank', 'noopener')}
                  className="h-8 text-xs gap-1"
                >
                  <Download className="w-3 h-3" /> Root CA
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={async () => {
                    const har = await api.proxyExportHar(200)
                    const blob = new Blob([JSON.stringify(har, null, 2)], { type: 'application/json' })
                    const url = URL.createObjectURL(blob)
                    const a = document.createElement('a')
                    a.href = url
                    a.download = 'beacon-traffic.har'
                    a.click()
                    URL.revokeObjectURL(url)
                  }}
                  className="h-8 text-xs gap-1"
                >
                  <Download className="w-3 h-3" /> HAR
                </Button>
              </div>
            </div>

            {proxySubTab === 'traffic' ? (
              <div className="flex-1 min-h-0 grid grid-cols-1 lg:grid-cols-[1.1fr_1fr]">
                <aside className="border-r border-border flex flex-col min-h-0">
                  <div className="p-2.5 border-b border-border flex items-center gap-2">
                    <div className="relative flex-1">
                      <Search className="w-3.5 h-3.5 text-muted-foreground absolute left-2.5 top-1/2 -translate-y-1/2" />
                      <Input
                        value={exchangeSearch}
                        onChange={(e) => setExchangeSearch(e.target.value)}
                        onKeyDown={(e) => { if (e.key === 'Enter') void loadProxy() }}
                        placeholder="Search URL, host, or request/response body…"
                        className="pl-8 h-8 text-xs"
                      />
                    </div>
                    <Button variant="outline" size="sm" onClick={() => void loadProxy()} className="h-8 text-xs">
                      Search
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon"
                      onClick={async () => {
                        await api.proxyClearExchanges()
                        setSelectedExchange(null)
                        await loadProxy()
                      }}
                      className="h-8 w-8 text-muted-foreground hover:text-destructive"
                      title="Clear captured traffic"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </Button>
                  </div>
                  <div className="flex-1 overflow-y-auto divide-y divide-border/50">
                    {exchanges.length === 0 ? (
                      <div className="p-8 text-center text-xs text-muted-foreground space-y-1">
                        <div>No HTTP/HTTPS traffic captured yet.</div>
                        <div className="font-mono text-[11px]">
                          HTTP_PROXY=http://127.0.0.1:{proxyPort || '8888'}
                        </div>
                      </div>
                    ) : (
                      exchanges.map((ex) => (
                        <button
                          key={ex.id}
                          type="button"
                          onClick={async () => setSelectedExchange(await api.proxyExchangeDetail(ex.id))}
                          className={`w-full px-3.5 py-2 text-left flex items-center gap-2.5 text-xs hover:bg-muted/40 ${
                            selectedExchange?.summary.id === ex.id ? 'bg-emerald-500/10 border-l-2 border-l-emerald-500' : ''
                          }`}
                        >
                          <span className={`font-mono font-semibold w-12 shrink-0 ${METHOD_BADGE[ex.method] || ''}`}>
                            {ex.method}
                          </span>
                          <span className="font-mono text-[11px] px-1.5 py-0.5 rounded bg-muted shrink-0">{ex.status}</span>
                          <span className="font-mono truncate flex-1">{ex.url}</span>
                          {ex.rewritten && <span className="text-[10px] text-amber-400 shrink-0">rewritten</span>}
                          <span className="text-[10px] font-mono text-muted-foreground shrink-0">{ex.duration_ms}ms</span>
                        </button>
                      ))
                    )}
                  </div>
                </aside>

                <section className="overflow-y-auto p-4 space-y-3">
                  {selectedExchange ? (
                    <>
                      <div className="flex items-center justify-between gap-2 pb-2 border-b border-border">
                        <div className="min-w-0">
                          <div className="font-mono text-xs font-semibold truncate">
                            {selectedExchange.summary.method} {selectedExchange.summary.url}
                          </div>
                          <div className="text-[11px] text-muted-foreground font-mono">
                            HTTP {selectedExchange.summary.status} · {selectedExchange.summary.duration_ms}ms · {selectedExchange.summary.resp_len} B
                          </div>
                        </div>
                        <div className="flex items-center gap-1.5 shrink-0">
                          <Button
                            size="sm"
                            variant="outline"
                            onClick={async () => {
                              await api.addTest({
                                name: `${selectedExchange.summary.method} ${selectedExchange.summary.host}`,
                                method: selectedExchange.summary.method as any,
                                url: selectedExchange.summary.url,
                                headers: selectedExchange.req_headers,
                                payload: (() => {
                                  try { return JSON.parse(selectedExchange.req_body) } catch { return {} }
                                })(),
                              })
                              toast.success('Saved endpoint to Beacon workspace')
                            }}
                            className="h-7 text-xs"
                          >
                            Save to Workspace
                          </Button>
                          <Button
                            size="sm"
                            variant="outline"
                            disabled={replayingId === selectedExchange.summary.id}
                            onClick={async () => {
                              setReplayingId(selectedExchange.summary.id)
                              try {
                                await api.proxyReplayExchange(selectedExchange.summary.id)
                                toast.success('Replayed exchange')
                                await loadProxy()
                              } finally {
                                setReplayingId(null)
                              }
                            }}
                            className="h-7 text-xs gap-1"
                          >
                            <RotateCw className={`w-3 h-3 ${replayingId === selectedExchange.summary.id ? 'animate-spin' : ''}`} />
                            Replay
                          </Button>
                        </div>
                      </div>
                      <div className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">Response Body</div>
                      <pre className="rounded-xl border border-border bg-muted/40 p-3 text-xs font-mono overflow-auto max-h-80">
                        {selectedExchange.resp_body || '(empty body)'}
                      </pre>
                    </>
                  ) : (
                    <div className="h-full flex items-center justify-center text-xs text-muted-foreground">
                      Select a captured exchange to inspect headers, body, replay, or save to workspace.
                    </div>
                  )}
                </section>
              </div>
            ) : (
              <div className="flex-1 overflow-y-auto p-6 space-y-4">
                <div className="flex items-center justify-between">
                  <div>
                    <h3 className="text-sm font-semibold">HTTP Rewrite Rules</h3>
                    <p className="text-xs text-muted-foreground">Modify headers, status codes, or bodies on-the-fly during proxy capture.</p>
                  </div>
                  <Button size="sm" onClick={() => setShowAddRule((v) => !v)} className="h-8 text-xs gap-1.5">
                    <Plus className="w-3.5 h-3.5" /> New Rule
                  </Button>
                </div>

                {showAddRule && (
                  <form onSubmit={handleCreateRule} className="rounded-xl border border-border bg-card p-4 grid grid-cols-1 sm:grid-cols-3 gap-3">
                    <Input value={ruleName} onChange={(e) => setRuleName(e.target.value)} placeholder="Rule name" className="h-8 text-xs" />
                    <select value={rulePhase} onChange={(e) => setRulePhase(e.target.value as any)} className="h-8 rounded-lg border border-border bg-background px-2 text-xs">
                      <option value="request">Phase: request</option>
                      <option value="response">Phase: response</option>
                    </select>
                    <Input value={ruleHost} onChange={(e) => setRuleHost(e.target.value)} placeholder="Host matcher (*.api.com)" className="h-8 text-xs font-mono" />
                    <select value={ruleActionType} onChange={(e) => setRuleActionType(e.target.value)} className="h-8 rounded-lg border border-border bg-background px-2 text-xs">
                      <option value="set_header">set_header</option>
                      <option value="delete_header">delete_header</option>
                      <option value="set_body">set_body</option>
                      <option value="set_status">set_status</option>
                    </select>
                    <Input value={ruleHeaderName} onChange={(e) => setRuleHeaderName(e.target.value)} placeholder="Header name" className="h-8 text-xs font-mono" />
                    <div className="flex gap-2">
                      <Input value={ruleValue} onChange={(e) => setRuleValue(e.target.value)} placeholder="Value" className="h-8 text-xs font-mono flex-1" />
                      <Button type="submit" size="sm" className="h-8 text-xs">Save</Button>
                    </div>
                  </form>
                )}

                <div className="rounded-xl border border-border bg-card divide-y divide-border/60">
                  {rules.length === 0 ? (
                    <div className="p-8 text-center text-xs text-muted-foreground">No rewrite rules configured.</div>
                  ) : (
                    rules.map((r) => (
                      <div key={r.id} className="px-4 py-3 flex items-center justify-between gap-3 text-xs">
                        <div className="flex items-center gap-3 min-w-0">
                          <input
                            type="checkbox"
                            checked={r.enabled}
                            onChange={async () => {
                              await api.proxyUpdateRule(r.id, { ...r, enabled: !r.enabled })
                              await loadProxy()
                            }}
                            className="accent-emerald-500"
                          />
                          <span className="font-medium truncate">{r.name}</span>
                          <span className="px-2 py-0.5 rounded bg-muted font-mono text-[10px]">{r.phase}</span>
                          {r.matchers.host && <span className="font-mono text-[11px] text-muted-foreground">{r.matchers.host}</span>}
                        </div>
                        <button
                          type="button"
                          onClick={async () => {
                            await api.proxyDeleteRule(r.id)
                            await loadProxy()
                          }}
                          className="p-1 text-muted-foreground hover:text-destructive"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    ))
                  )}
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      {/* NEW SECURITY AUDIT DIALOG — Project / Environment / Endpoint Picker */}
      <Dialog open={showNewAudit} onOpenChange={setShowNewAudit}>
        <DialogContent className="sm:max-w-[560px]">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-base">
              <ShieldCheck className="w-4 h-4 text-emerald-500" /> New Scoped Security Audit
            </DialogTitle>
          </DialogHeader>

          <form onSubmit={handleCreateTask} className="space-y-4">
            {/* Target Source Toggle */}
            <div className="grid grid-cols-2 gap-1.5 rounded-xl border border-border bg-muted/30 p-1">
              <button
                type="button"
                onClick={() => setTargetSource('project')}
                disabled={projects.length === 0}
                className={`py-1.5 rounded-lg text-xs font-medium flex items-center justify-center gap-1.5 transition-colors disabled:opacity-40 ${
                  targetSource === 'project' ? 'bg-background text-foreground shadow-xs border border-border' : 'text-muted-foreground'
                }`}
              >
                <FolderKanban className="w-3.5 h-3.5" /> From Beacon Project
              </button>
              <button
                type="button"
                onClick={() => setTargetSource('custom')}
                className={`py-1.5 rounded-lg text-xs font-medium flex items-center justify-center gap-1.5 transition-colors ${
                  targetSource === 'custom' ? 'bg-background text-foreground shadow-xs border border-border' : 'text-muted-foreground'
                }`}
              >
                <Globe className="w-3.5 h-3.5" /> Custom URL
              </button>
            </div>

            {targetSource === 'project' && pickedProject ? (
              <div className="space-y-3 rounded-xl border border-border bg-muted/15 p-3.5">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  <div>
                    <label className="text-[11px] font-medium text-muted-foreground block mb-1">Project</label>
                    <select
                      value={pickedProject.id}
                      onChange={(e) => setPickedProjectId(e.target.value)}
                      className="w-full h-9 rounded-lg border border-border bg-background px-2.5 text-xs"
                    >
                      {projects.map((p) => (
                        <option key={p.id} value={p.id}>{p.name}</option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="text-[11px] font-medium text-muted-foreground block mb-1">Environment</label>
                    <select
                      value={pickedEnv?.id || ''}
                      onChange={(e) => setPickedEnvId(e.target.value)}
                      className="w-full h-9 rounded-lg border border-border bg-background px-2.5 text-xs"
                    >
                      {(pickedProject.environments || []).map((env) => (
                        <option key={env.id} value={env.id}>
                          {env.name} {env.base_url ? `(${env.base_url})` : ''}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>

                {pickedProject.id === currentProjectId && currentEndpoints.length > 0 && (
                  <div>
                    <label className="text-[11px] font-medium text-muted-foreground block mb-1">
                      Specific Endpoint (optional — leave blank to audit base URL)
                    </label>
                    <select
                      value={pickedEndpointUrl}
                      onChange={(e) => setPickedEndpointUrl(e.target.value)}
                      className="w-full h-9 rounded-lg border border-border bg-background px-2.5 text-xs font-mono"
                    >
                      <option value="">Entire Base URL ({pickedEnv?.base_url || defaultTargetUrl})</option>
                      {currentEndpoints.slice(0, 60).map((ep) => (
                        <option key={ep.id} value={ep.url}>
                          [{ep.method}] {ep.name || ep.url}
                        </option>
                      ))}
                    </select>
                  </div>
                )}

                <div className="flex items-center gap-2 text-[11px] font-mono text-emerald-500 bg-background/80 border border-border rounded-lg px-2.5 py-1.5">
                  <FileCode2 className="w-3.5 h-3.5 shrink-0" />
                  <span className="truncate">{resolvedTargetUrl || 'No base URL set on this environment'}</span>
                </div>
              </div>
            ) : (
              <div>
                <label className="text-[11px] font-medium text-muted-foreground block mb-1">Authorized Target URL</label>
                <Input
                  value={customUrl}
                  onChange={(e) => setCustomUrl(e.target.value)}
                  placeholder="https://api.example.com"
                  className="h-9 text-xs font-mono"
                />
              </div>
            )}

            {/* Goal Presets */}
            <div className="space-y-2">
              <label className="text-[11px] font-medium text-muted-foreground block">Audit Objective</label>
              <div className="flex flex-wrap gap-1.5">
                {GOAL_PRESETS.map((p) => (
                  <button
                    key={p.id}
                    type="button"
                    onClick={() => {
                      setGoalPreset(p.id)
                      setCustomGoal(p.goal)
                    }}
                    className={`px-2.5 py-1 rounded-lg border text-[11px] font-medium transition-colors flex items-center gap-1 ${
                      goalPreset === p.id
                        ? 'border-emerald-500/50 bg-emerald-500/10 text-emerald-400'
                        : 'border-border bg-background text-muted-foreground hover:text-foreground'
                    }`}
                  >
                    {goalPreset === p.id && <Check className="w-3 h-3" />}
                    {p.label}
                  </button>
                ))}
              </div>
              <Input
                value={customGoal}
                onChange={(e) => {
                  setGoalPreset('custom')
                  setCustomGoal(e.target.value)
                }}
                className="h-9 text-xs"
              />
            </div>

            {/* Scope & Guardrails */}
            <div className="rounded-xl border border-border bg-muted/15 p-3 space-y-2.5">
              <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                <SlidersHorizontal className="w-3 h-3" /> Scope &amp; Guardrails
              </div>
              <Input
                value={allowedHosts}
                onChange={(e) => setAllowedHosts(e.target.value)}
                placeholder={`Allowed hosts (default: ${hostFromUrl(resolvedTargetUrl) || 'target host'})`}
                className="h-8 text-xs font-mono"
              />
              <div className="flex flex-col gap-1.5 text-xs text-muted-foreground">
                <label className="inline-flex items-center gap-2 cursor-pointer">
                  <input type="checkbox" checked={confirmMutations} onChange={(e) => setConfirmMutations(e.target.checked)} className="accent-emerald-500" />
                  <span>Require human approval before mutating requests (POST/PUT/PATCH/DELETE)</span>
                </label>
                <label className="inline-flex items-center gap-2 cursor-pointer">
                  <input type="checkbox" checked={blockPrivateIps} onChange={(e) => setBlockPrivateIps(e.target.checked)} className="accent-emerald-500" />
                  <span>Block private / loopback IP addresses</span>
                </label>
              </div>
            </div>

            <DialogFooter>
              <Button type="button" variant="outline" size="sm" onClick={() => setShowNewAudit(false)}>
                Cancel
              </Button>
              <Button
                type="submit"
                size="sm"
                disabled={creatingTask || !resolvedTargetUrl}
                className="gap-1.5 bg-emerald-600 hover:bg-emerald-500 text-white"
              >
                {creatingTask ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Play className="w-3.5 h-3.5" />}
                Run Scoped Audit
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* PROXY SETUP & HTTPS TRUST CA DIALOG */}
      <Dialog open={showProxySetup} onOpenChange={setShowProxySetup}>
        <DialogContent className="sm:max-w-[600px]">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-base">
              <Terminal className="w-4 h-4 text-emerald-500" /> Capture Proxy Setup &amp; HTTPS Trust CA
            </DialogTitle>
          </DialogHeader>
          {(() => {
            const pAddr = (proxyAddr || `127.0.0.1:${proxyPort || '8888'}`).replace('0.0.0.0', '127.0.0.1')
            const ca = caCertPath || 'config/proxy_ca_cert.pem'
            const items = [
              {
                key: 'curl-http',
                title: '1. Quick Test (HTTP)',
                hint: 'Kirim 1 request lewat proxy — langsung muncul di Live Traffic',
                cmd: `curl -x http://${pAddr} http://httpbin.org/get`,
              },
              {
                key: 'curl-https',
                title: '2. Quick Test (HTTPS MITM)',
                hint: 'Pakai Root CA lokal Beacon langsung tanpa install manual',
                cmd: `curl --cacert "${ca}" -x http://${pAddr} https://httpbin.org/get`,
              },
              {
                key: 'shell-env',
                title: '3. Route Terminal / Node / Python Apps',
                hint: 'Jalankan di terminal sebelum start dev app / CLI',
                cmd: `export HTTP_PROXY=http://${pAddr} HTTPS_PROXY=http://${pAddr} NODE_EXTRA_CA_CERTS="${ca}" SSL_CERT_FILE="${ca}"`,
              },
              {
                key: 'macos-trust',
                title: '4. Trust CA di macOS Keychain (Chrome / Safari / Desktop)',
                hint: 'Jalankan sekali saja agar browser percaya sertifikat HTTPS MITM Beacon',
                cmd: `sudo security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain "${ca}"`,
              },
            ]
            return (
              <div className="space-y-3">
                {items.map((item) => (
                  <div key={item.key} className="rounded-xl border border-border bg-muted/20 p-3 space-y-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <div>
                        <div className="text-xs font-semibold">{item.title}</div>
                        <div className="text-[11px] text-muted-foreground">{item.hint}</div>
                      </div>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() => void copySnippet(item.key, item.cmd)}
                        className="h-7 px-2.5 text-[11px] gap-1 shrink-0"
                      >
                        {copiedKey === item.key ? <Check className="w-3 h-3 text-emerald-500" /> : <Copy className="w-3 h-3" />}
                        {copiedKey === item.key ? 'Copied' : 'Copy'}
                      </Button>
                    </div>
                    <pre className="rounded-lg bg-background border border-border px-2.5 py-2 text-[11px] font-mono overflow-x-auto whitespace-pre-wrap break-all">
                      {item.cmd}
                    </pre>
                  </div>
                ))}
              </div>
            )
          })()}
          <DialogFooter>
            <Button
              variant="outline"
              size="sm"
              onClick={async () => window.open(await api.proxyCaDownloadUrl(), '_blank', 'noopener')}
              className="gap-1.5 text-xs"
            >
              <Download className="w-3.5 h-3.5" /> Download Root CA (.crt)
            </Button>
            <Button size="sm" onClick={() => setShowProxySetup(false)} className="text-xs">
              Done
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* WEBHOOK NOTIFY DIALOG */}
      <Dialog open={showNotifyDialog} onOpenChange={setShowNotifyDialog}>
        <DialogContent className="sm:max-w-[440px]">
          <DialogHeader>
            <DialogTitle className="text-base">Notify Slack / Discord Webhook</DialogTitle>
          </DialogHeader>
          <div className="space-y-3">
            <p className="text-xs text-muted-foreground">
              Send a summary of the {findings.length} recorded security findings to your team channel.
            </p>
            <Input
              value={webhookUrl}
              onChange={(e) => setWebhookUrl(e.target.value)}
              placeholder="https://discord.com/api/webhooks/… or https://hooks.slack.com/…"
              className="h-9 text-xs font-mono"
            />
          </div>
          <DialogFooter>
            <Button variant="outline" size="sm" onClick={() => setShowNotifyDialog(false)}>Cancel</Button>
            <Button
              size="sm"
              disabled={!webhookUrl.trim() || notifying}
              onClick={async () => {
                setNotifying(true)
                try {
                  await api.secNotifyFindings(webhookUrl.trim())
                  toast.success('Security summary sent to webhook')
                  setWebhookUrl('')
                  setShowNotifyDialog(false)
                } catch (err: any) {
                  toast.error(err?.message || 'Webhook delivery failed')
                } finally {
                  setNotifying(false)
                }
              }}
              className="bg-emerald-600 hover:bg-emerald-500 text-white"
            >
              {notifying ? 'Sending…' : 'Send Alert'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}

function LinkedGraphSvg({
  assets,
  explorations,
  anchors,
}: {
  assets: SecAssetNode[]
  explorations: SecExplorationNode[]
  anchors: SecAnchorEdge[]
}) {
  const maxAssets = assets.slice(0, 10)
  const maxExps = explorations.slice(0, 10)
  const rows = Math.max(maxAssets.length, maxExps.length, 1)
  const height = Math.max(180, rows * 40 + 28)
  const assetPos = new Map(maxAssets.map((a, i) => [a.id, { x: 210, y: 26 + i * 40 }]))
  const expPos = new Map(maxExps.map((e, i) => [e.id, { x: 470, y: 26 + i * 40 }]))

  return (
    <svg viewBox={`0 0 680 ${height}`} className="w-full h-auto max-h-[380px] overflow-visible">
      {anchors.map((edge, idx) => {
        const a = assetPos.get(edge.asset_id)
        const e = expPos.get(edge.exploration_id)
        if (!a || !e) return null
        return (
          <path
            key={idx}
            d={`M ${a.x} ${a.y} C ${a.x + 110} ${a.y}, ${e.x - 110} ${e.y}, ${e.x} ${e.y}`}
            fill="none"
            stroke="currentColor"
            className="text-emerald-500/35"
            strokeWidth={1.5}
          />
        )
      })}
      {maxAssets.map((a) => {
        const p = assetPos.get(a.id)!
        return (
          <g key={a.id}>
            <rect x={8} y={p.y - 13} width={202} height={26} rx={7} className="fill-emerald-500/10 stroke-emerald-500/35" strokeWidth={1} />
            <text x={18} y={p.y + 4} className="fill-foreground text-[10.5px] font-mono">
              {a.label.length > 28 ? `${a.label.slice(0, 27)}…` : a.label}
            </text>
          </g>
        )
      })}
      {maxExps.map((e) => {
        const p = expPos.get(e.id)!
        const tone =
          e.status === 'completed'
            ? 'fill-sky-500/10 stroke-sky-500/35'
            : e.status === 'blocked'
              ? 'fill-red-500/10 stroke-red-500/35'
              : 'fill-amber-500/10 stroke-amber-500/35'
        return (
          <g key={e.id}>
            <rect x={470} y={p.y - 13} width={202} height={26} rx={7} className={tone} strokeWidth={1} />
            <text x={480} y={p.y + 4} className="fill-foreground text-[10.5px] font-mono">
              {e.intent.length > 28 ? `${e.intent.slice(0, 27)}…` : e.intent}
            </text>
          </g>
        )
      })}
    </svg>
  )
}
