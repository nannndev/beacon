import { useCallback, useState, useEffect, useRef } from 'react'
import { TestConfig, Project, Endpoint, RunConfig, CollectionItem, ProjectNotifications, SharingStatus, AgentContextPayload, AgentLiveStatus, AgentBubbleAction } from './types'
import { flattenItems, collectRequestsUnderFolder } from './lib/utils'
import { insertIntoFolder, renameItem, duplicateFolder, removeItem } from './lib/tree'
import { Sidebar } from './components/Sidebar'
import { Header } from './components/Header'
import { AgentDrawer } from './components/AgentDrawer'
import { AgentTrigger } from './components/agent/AgentTrigger'
import { EndpointTable } from './components/EndpointTable'
import { ExecutionControls, ExecSettings, DEFAULT_SETTINGS, settingsToConfig, configToSettings } from './components/ExecutionControls'
import { ResultsPanel, type ResultsTab } from './components/ResultsPanel'
import { usePersistentState } from './hooks/usePersistentState'
import { RunBar } from './components/RunBar'
import LiveMonitor from './components/LiveMonitor'
import EndpointEditor from './components/EndpointEditor'
import { ProjectDialog } from './components/dialogs/ProjectDialog'
import { ImportDialog } from './components/dialogs/ImportDialog'
import { EnvironmentsDialog } from './components/dialogs/EnvironmentsDialog'
import { GlobalVarsDialog } from './components/dialogs/GlobalVarsDialog'
import { ExportDialog } from './components/dialogs/ExportDialog'
import type { ProjectExportFormat } from './lib/projectExport'
import { ProjectSettingsPage } from './components/dialogs/ProjectSettingsDialog'
import { JoinLocalProjectDialog } from './components/dialogs/JoinLocalProjectDialog'
import { SettingsDialog } from './components/dialogs/SettingsDialog'
import { LoadingScreen } from './components/LoadingScreen'
import { McpPage } from './pages/McpPage'
import { CliPage } from './pages/CliPage'
import { GatewayPage } from './pages/GatewayPage'
import { SecurityPage } from './pages/SecurityPage'
import { CommandPalette, type Command } from './components/CommandPalette'
import { applyThemePref, resolveTheme } from './lib/theme'
import { track } from './lib/analytics'
import { FilePlus, FolderPlus, Play, ListVideo, Square, History as HistoryIcon, Plug as PlugIcon, SquareTerminal, Bot as BotIcon, ShieldCheck as ShieldIcon, SlidersHorizontal, Globe, Braces, Upload as UploadIcon, Download as DownloadIcon, SunMoon, Eye, BrainCircuit } from 'lucide-react'
import { ScenarioMonitor } from './components/ScenarioMonitor'
import type { TestData } from './components/TestDataPicker'
import type { CloneRepositoryResult, LinkedProjectImportResult, SendResponse } from './lib/api'
import { useRun } from './hooks/useRun'
import { useScenarioRun, type ScenarioEndpoint } from './hooks/useScenarioRun'
import type { ActiveRun, RunLock, RunOutcome, RunOwner } from './lib/runSession'
import { api } from './lib/api'
import { toast } from './components/ui/toast'
import Onboarding from './pages/Onboarding'
import { hasJsonPlaceholderSample } from './lib/sampleProject'
import { captureExample } from './lib/mockExamples'
import { useAppView } from './hooks/useAppView'
import { HistoryPage } from './pages/HistoryPage'
import { MODE_DEFAULTS, type ModeParams, type ScenarioParams, type TestMode } from './types/testModes'
import { buildRunPayload } from './lib/modePayload'
import { loadTestModePreferences } from './lib/testModePreferences'
import { useConfirmDialog } from './components/ui/confirm-dialog'
import { SendResponsePanel } from './components/SendResponsePanel'
import { WorkspaceTraceBackground } from './components/WorkspaceTraceBackground'
import { isDesktop } from './lib/platform'
import { TokenAutocomplete } from './components/TokenAutocomplete'
import { QuickEditDialog } from './components/dialogs/QuickEditDialog'
import { EditorTabBar, type EditorTabLabel } from './components/EditorTabBar'
import { closeTab, emptyTabs, openEndpointTab, openNewTab, pruneTabs, activateTab, type EditorTabsState } from './lib/editorTabs'

interface SendState {
  endpointId: string
  endpointName: string
  response: SendResponse | null
  loading: boolean
}

const toScenarioEndpoint = ({ id, name, method, target_type }: Endpoint): ScenarioEndpoint =>
  ({ id, name, method, targetType: target_type === 'web' ? 'web' : 'api' })

function loadGlobalSettings(): ExecSettings {
  try {
    const raw = localStorage.getItem('exec_settings')
    if (raw) return { ...DEFAULT_SETTINGS, ...JSON.parse(raw) }
  } catch {
    /* ignore */
  }
  return DEFAULT_SETTINGS
}

function App() {
  // First-run onboarding: shown once, then remembered in localStorage. This is
  // in-app onboarding — the marketing landing page lives in the separate
  // `landing/` project, not bundled here.
  const [showIntro, setShowIntro] = useState<boolean>(() => {
    try {
      return localStorage.getItem('beacon_onboarded') !== '1'
    } catch {
      return false
    }
  })

  const finishIntro = () => {
    try {
      localStorage.setItem('beacon_onboarded', '1')
    } catch {
      /* ignore */
    }
    setShowIntro(false)
  }

  const [config, setConfig] = useState<TestConfig>({ base_url: '', variables: {}, tests: [] })
  const [projects, setProjects] = useState<Project[]>([])
  const [currentProjectId, setCurrentProjectId] = useState('')
  const [globalVariables, setGlobalVariables] = useState<Record<string, string>>({})
  const [initializing, setInitializing] = useState(true)
  const [initializationError, setInitializationError] = useState(false)
  const [retryToken, setRetryToken] = useState(0)

  // Open request editors. Every tab stays mounted while hidden so its draft
  // survives switching; `null` active key shows the workspace.
  const [editorTabs, setEditorTabs] = useState<EditorTabsState>(emptyTabs)
  const [dirtyTabs, setDirtyTabs] = useState<Record<string, boolean>>({})
  const activeTab = editorTabs.tabs.find((tab) => tab.key === editorTabs.activeKey) || null
  const showEditor = activeTab !== null
  const editingId = activeTab?.testId ?? null

  const [showProjectDialog, setShowProjectDialog] = useState(false)
  const [showJoinProjectDialog, setShowJoinProjectDialog] = useState(false)
  const [showImportDialog, setShowImportDialog] = useState(false)
  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(() => localStorage.getItem('sidebar_collapsed') === 'true')
  const [showEnvDialog, setShowEnvDialog] = useState(false)
  const [showGlobalDialog, setShowGlobalDialog] = useState(false)
  const [showProjectSettings, setShowProjectSettings] = useState(false)
  const [showSettings, setShowSettings] = useState(false)
  const [showPalette, setShowPalette] = useState(false)
  const [showAgent, setShowAgent] = useState(false)
  const [agentStatus, setAgentStatus] = useState<AgentLiveStatus>({ state: 'idle', mode: 'agent' })
  const [agentOrigin, setAgentOrigin] = useState<{ x: number; y: number } | undefined>(undefined)
  const agentActionRef = useRef<((action: AgentBubbleAction) => void) | null>(null)
  const handleAgentActionReady = useCallback((fn: ((action: AgentBubbleAction) => void) | null) => {
    agentActionRef.current = fn
  }, [])
  const [sampleProjectBusy, setSampleProjectBusy] = useState(false)
  const [showExportDialog, setShowExportDialog] = useState(false)
  const [exportInitialFormat, setExportInitialFormat] = useState<ProjectExportFormat>('html')
  const [sharingStatus, setSharingStatus] = useState<SharingStatus | null>(null)
  const [sharingStatusLoading, setSharingStatusLoading] = useState(false)
  // Single-send results, test data and unseen run outcomes are kept per project,
  // so opening another project never shows (or uses) this one's.
  const [sends, setSends] = useState<Record<string, SendState | null>>({})
  const [testDataByProject, setTestDataByProject] = useState<Record<string, TestData | null>>({})
  const [unseenOutcomes, setUnseenOutcomes] = useState<Record<string, RunOutcome>>({})

  useEffect(() => {
    if (!isDesktop()) return
    let cancelled = false
    const verifyBackend = async () => {
      try {
        const info = await api.systemInfo()
        const required = ['scenario.start', 'sharing.v1', 'project.import.preview', 'project.file-sync.v1', 'project.file-sync.import.v1', 'project.repository.inspect.v1', 'project.git.v1', 'project.git.diff.v1', 'project.git.branches.v1', 'project.git.compare.v1']
        const missing = required.filter((capability) => !info.capabilities?.includes(capability))
        if (!cancelled && missing.length) {
          toast.error('Beacon backend is older than the desktop UI. Fully close Beacon and install the latest release.')
        }
      } catch (error: any) {
        if (!cancelled && /incompatible|not found/i.test(error?.message || '')) {
          toast.error('Backend version mismatch detected. Fully close Beacon and reinstall the latest release.')
        }
      }
    }
    void verifyBackend()
    return () => { cancelled = true }
  }, [])

  const [resultsTab, setResultsTab] = useState<ResultsTab>('monitor')
  const [resultsOpen, setResultsOpen] = usePersistentState('beacon.ui.resultsOpen', false)
  const revealResults = (tab: ResultsTab) => { setResultsTab(tab); setResultsOpen(true) }
  const [testMode, setTestMode] = useState<TestMode>(() => loadTestModePreferences().selectedMode)

  // Execution settings: a global default (persisted) + an active view that may
  // be a per-endpoint override.
  const [globalSettings, setGlobalSettings] = useState<ExecSettings>(loadGlobalSettings)
  const [settings, setSettings] = useState<ExecSettings>(globalSettings)
  const [overrideEnabled, setOverrideEnabled] = useState(false)
  const [selectedTestId, setSelectedTestId] = useState<string | null>(null)

  const currentProject = projects.find((p) => p.id === currentProjectId)
  const currentEnv = currentProject?.environments?.find((e) => e.id === currentProject?.current_environment_id)
  // CSV/JSON test data for data-driven runs; kept in memory only.
  const testData = testDataByProject[currentProjectId] ?? null
  const setTestData = (value: TestData | null) => setTestDataByProject((all) => ({ ...all, [currentProjectId]: value }))
  const sendState = sends[currentProjectId] ?? null
  const setSendState = (projectId: string, value: SendState | null) => setSends((all) => ({ ...all, [projectId]: value }))
  const sendResult = sendState
  const sendingTestId = sendState?.loading ? sendState.endpointId : null

  // One run per project; projects run in parallel. A run belongs to the project it started in.
  const [runLock] = useState<RunLock>(() => new Map())
  const runOwner: RunOwner = {
    projectId: currentProjectId,
    projectName: currentProject?.name || 'Project',
    environmentId: currentEnv?.id,
    dataset: testData?.spec ?? null,
  }
  const currentProjectIdRef = useRef(currentProjectId)
  currentProjectIdRef.current = currentProjectId
  const handleRunFinished = (projectId: string, outcome: RunOutcome) => {
    if (projectId !== currentProjectIdRef.current) setUnseenOutcomes((all) => ({ ...all, [projectId]: outcome }))
  }
  const run = useRun(runOwner, runLock, handleRunFinished)
  const scenario = useScenarioRun(runOwner, runLock, (projectId, outcome) => {
    handleRunFinished(projectId, outcome)
    void fetchAll().catch(() => {}) // pick up any tokens the chain refreshed
  })
  const scenarioBusy = scenario.busy
  const activeRuns = [...run.activeRuns, ...scenario.activeRuns].sort((a, b) => a.startedAt - b.startedAt)
  const currentRun = activeRuns.find((active) => active.projectId === currentProjectId)
  const stopRun = (active: ActiveRun) => (active.kind === 'scenario' ? scenario : run).stop(active.projectId)
  const stopCurrentRun = async () => { if (currentRun) await stopRun(currentRun) }
  const runBlockedReason = currentRun?.stopping ? 'Waiting for the last requests to finish' : null

  useEffect(() => {
    setUnseenOutcomes((all) => {
      if (!(currentProjectId in all)) return all
      const { [currentProjectId]: _seen, ...rest } = all
      return rest
    })
  }, [currentProjectId])

  const appView = useAppView()
  const { confirm, confirmationDialog } = useConfirmDialog()

  const projectItems: CollectionItem[] = currentProject?.items || []
  const effectiveTests = flattenItems(projectItems).length ? flattenItems(projectItems) : (config.tests as Endpoint[])
  const selectedName = effectiveTests.find((t) => t.id === selectedTestId)?.name || (config.tests as any[]).find((t) => t.id === selectedTestId)?.name
  const selectedTargetType = effectiveTests.find((t) => t.id === selectedTestId)?.target_type
    || (config.tests as Endpoint[]).find((t) => t.id === selectedTestId)?.target_type
    || 'api'

  useEffect(() => {
    if (!currentProjectId) {
      setSharingStatus(null)
      setSharingStatusLoading(false)
      return
    }
    let cancelled = false
    setSharingStatus(null)
    setSharingStatusLoading(true)
    const refreshSharing = () => api.sharingStatus(currentProjectId)
      .then((status) => { if (!cancelled) setSharingStatus(status) })
      .catch(() => { if (!cancelled) setSharingStatus(null) })
      .finally(() => { if (!cancelled) setSharingStatusLoading(false) })
    void refreshSharing()
    const timer = showProjectSettings ? window.setInterval(refreshSharing, 1000) : undefined
    return () => {
      cancelled = true
      if (timer) window.clearInterval(timer)
    }
  }, [currentProjectId, showProjectSettings])

  useEffect(() => {
    if (!currentProjectId || !sharingStatus?.sharing_enabled) return
    let cancelled = false
    let retryTimer: number | undefined
    const watch = async () => {
      try {
        const result = sharingStatus?.member
          ? await api.watchSharedProject(currentProjectId, 5, {
              targetId: showEditor ? editingId || undefined : selectedTestId || undefined,
              targetName: showEditor
                ? effectiveTests.find((test) => test.id === editingId)?.name
                : selectedName,
              activity: showEditor && editingId ? 'editing' : selectedTestId ? 'viewing' : undefined,
            })
          : await api.syncSharedProject(currentProjectId)
        if (!cancelled) setSharingStatus(result.status)
        if (!cancelled && result.changed) await fetchAll()
      } catch {
        // Connection state is reported by the backend on the next status read.
      }
      if (!cancelled) retryTimer = window.setTimeout(watch, sharingStatus?.member ? 100 : 1500)
    }
    void watch()
    return () => { cancelled = true; if (retryTimer) window.clearTimeout(retryTimer) }
  }, [currentProjectId, sharingStatus?.sharing_enabled, Boolean(sharingStatus?.member), showEditor, editingId, selectedTestId, selectedName])

  // The backend sidecar is launched and supervised by the Tauri Rust layer
  // (see src-tauri/src/main.rs), not from here — the React unmount cleanup did
  // not fire reliably on a hard window close, leaving orphan backend processes.

  useEffect(() => {
    let cancelled = false
    const bootstrap = async () => {
      setInitializing(true)
      setInitializationError(false)
      // The bundled Python sidecar can cold-start slowly on a first launch
      // (macOS Gatekeeper scanning a freshly-built binary, PyInstaller onefile
      // unpacking), so poll generously — ~30s — before surfacing an error.
      for (let attempt = 0; attempt < 60 && !cancelled; attempt += 1) {
        try {
          await fetchAll()
          if (!cancelled) setInitializing(false)
          return
        } catch {
          await new Promise((resolve) => setTimeout(resolve, 500))
        }
      }
      if (!cancelled) {
        setInitializing(false)
        setInitializationError(true)
      }
    }
    void bootstrap()
    return () => { cancelled = true }
  }, [retryToken])

  // ---- Data loading -----------------------------------------------------
  const fetchAll = async () => {
    const [data, nextConfig] = await Promise.all([api.listProjects(), api.getConfig()])
    setProjects(data.projects || [])
    setCurrentProjectId(data.current_project_id || '')
    setGlobalVariables(data.global_variables || {})
    setConfig(nextConfig)
  }
  const fetchConfig = async () => { try { setConfig(await api.getConfig()) } catch {} }

  // ---- Projects / environments -----------------------------------------
  /** Returns false when the user chose to stay. */
  const switchProject = async (id: string): Promise<boolean> => {
    if (id === currentProjectId) return true
    if (Object.values(dirtyTabs).some(Boolean) && !await confirm({
      title: 'Discard unsaved changes?',
      description: 'Some open requests have edits that have not been saved. Switching projects closes every open tab.',
      confirmLabel: 'Discard and switch',
      cancelLabel: 'Stay here',
    })) return false
    setEditorTabs(emptyTabs)
    setDirtyTabs({})
    setSelectedTestId(null)
    try {
      const data: any = await api.switchProject(id)
      if (data?.config) setConfig(data.config)
    } catch {}
    setCurrentProjectId(id)
    await fetchAll()
    return true
  }

  // Jump from anywhere to the results of a run in progress.
  const openRun = async (active: ActiveRun) => {
    if (!await switchProject(active.projectId)) return
    appView.openWorkspace()
    setShowProjectSettings(false)
    setEditorTabs((state) => ({ ...state, activeKey: null }))
    revealResults(active.kind === 'scenario' ? 'scenario' : 'monitor')
  }

  const switchEnv = async (envId: string) => {
    if (!currentProjectId) return
    try {
      const data: any = await api.switchEnvironment(currentProjectId, envId)
      if (data?.config) setConfig(data.config)
    } catch {}
    await fetchAll()
  }

  const createProject = async (name: string, base: string) => {
    try {
      const p = await api.createProject(name, base || undefined)
      setShowProjectDialog(false)
      await switchProject(p.id)
      toast.success('Project created')
    } catch (e: any) {
      toast.error(e?.message || 'Failed to create project')
    }
  }

  const addSampleProject = async () => {
    setSampleProjectBusy(true)
    try {
      const result = await api.addJsonPlaceholderSample()
      await fetchAll()
      setCurrentProjectId(result.project_id)
      setSelectedTestId(null)
      toast.success(
        result.created
          ? 'JSONPlaceholder sample project added'
          : 'JSONPlaceholder sample project opened',
      )
    } catch (error: any) {
      toast.error(error?.message || 'Failed to add sample project')
    } finally {
      setSampleProjectBusy(false)
    }
  }

  const createFolder = async () => {
    if (!currentProjectId) return
    const folderName = window.prompt('New folder name', 'New Folder')
    if (!folderName) return
    const newFolder: any = {
      id: (crypto as any).randomUUID ? (crypto as any).randomUUID() : 'f-' + Date.now(),
      name: folderName,
      type: 'folder',
      items: [],
    }
    const currentItems = currentProject?.items || []
    const newItems = [...currentItems, newFolder]
    try {
      await api.updateProjectItems(currentProjectId, newItems)
      await fetchAll()
      toast.success('Folder created')
    } catch (e: any) {
      toast.error(e?.message || 'Failed to create folder')
    }
  }

  const renameFolder = async (folderId: string, currentName: string) => {
    if (!currentProject) return
    const name = window.prompt('Rename folder', currentName)?.trim()
    if (!name || name === currentName) return
    if (await saveItems(renameItem(currentProject.items || [], folderId, name))) {
      toast.success('Folder renamed')
    }
  }

  const duplicateFolderAction = async (folderId: string) => {
    if (!currentProject) return
    if (await saveItems(duplicateFolder(currentProject.items || [], folderId))) {
      toast.success('Folder duplicated')
    }
  }

  const deleteFolder = async (folderId: string, name: string) => {
    if (!currentProject) return
    if (!await confirm({
      title: `Delete “${name}”?`,
      description: 'The folder and every endpoint inside it will be removed.',
      confirmLabel: 'Delete folder',
      detail: 'This action cannot be undone.',
    })) return
    if (await saveItems(removeItem(currentProject.items || [], folderId))) {
      toast.success('Folder deleted')
    }
  }

  const runFolder = async (folderId: string) => {
    const tests = collectRequestsUnderFolder(projectItems, folderId)
    if (!tests.length) {
      toast.error('No endpoints in this folder')
      return
    }
    if (!await confirm({
      title: `Run ${tests.length} endpoints?`,
      description: 'Beacon will queue every endpoint in this folder using its saved run settings.',
      confirmLabel: 'Start folder run',
      tone: 'action',
    })) return
    if (!currentRun) revealResults('monitor')
    run.startAll(
      tests.map((ep) => ({
        testId: ep.id,
        name: ep.name,
        cfg: ep.run_config ?? settingsToConfig(globalSettings),
      })),
      { sourceType: 'folder', targetId: folderId, targetName: 'Folder run' },
    )
  }

  // Run a folder's endpoints in order as a chained scenario (one send each;
  // variables refreshed by extractors carry into later steps).
  const runFolderAsScenario = async (folderId: string) => {
    const tests = collectRequestsUnderFolder(projectItems, folderId)
    if (!tests.length) {
      toast.error('No endpoints in this folder')
      return
    }
    if (!await confirm({
      title: `Run ${tests.length}-step scenario?`,
      description: 'Endpoints will run in order. Extracted variables can be passed into the next step.',
      confirmLabel: 'Start scenario',
      tone: 'action',
    })) return
    // With Scenario mode selected, honor its traffic settings (users,
    // iterations, ramp-up, ...) like "Run project journey" does; otherwise
    // keep the single quick pass.
    const preferences = loadTestModePreferences()
    const configured = preferences.selectedMode === 'scenario'
    const params = (configured ? preferences.paramsByMode.scenario : MODE_DEFAULTS.scenario) as ScenarioParams
    if (!currentRun) revealResults('scenario')
    await scenario.start(tests.map(toScenarioEndpoint), params, configured ? undefined : { continue_on_error: false })
  }

  const saveProjectSettings = async (name: string, notifications: ProjectNotifications) => {
    if (!currentProjectId || !name) return
    try {
      await api.updateNotifications(currentProjectId, notifications)
      if (name !== currentProject?.name) await api.renameProject(currentProjectId, name)
      toast.success('Project settings saved')
      setShowProjectSettings(false)
      await fetchAll()
    } catch (e: any) {
      toast.error(e?.message || 'Failed to save project settings')
    }
  }

  const deleteProject = async () => {
    if (!currentProject) return
    if (!await confirm({
      title: `Delete “${currentProject.name}”?`,
      description: 'This project, its folders, environments, and endpoints will be removed.',
      confirmLabel: 'Delete project',
      detail: 'This action cannot be undone.',
    })) return
    try {
      await stopCurrentRun()
      await api.deleteProject(currentProjectId)
      toast.success('Project deleted')
      setShowProjectSettings(false)
      setSelectedTestId(null)
      await fetchAll()
    } catch (e: any) {
      toast.error(e?.message || 'Failed to delete project')
    }
  }

  // ---- export / import (Postman-style) ---------------------------------
  const openExportDialog = (initialFormat: ProjectExportFormat = 'html') => {
    if (!currentProject) return
    setExportInitialFormat(initialFormat)
    setShowExportDialog(true)
  }

  const exportProject = async () => {
    openExportDialog('html')
  }

  // Parse + send to backend; throws so ImportDialog can surface the error inline.
  const doImport = async (payload: unknown) => {
    const res = await api.importProject(payload)
    toast.success(`Imported "${res.name}" — ${res.imported.tests} endpoint(s)`)
    await switchProject(res.id)
  }

  const finishLinkedProjectImport = async (result: LinkedProjectImportResult, source: 'folder' | 'git') => {
    await fetchAll()
    const sourceLabel = source === 'git' ? 'repository' : 'folder'
    toast.success(`Opened "${result.project_name}" from ${sourceLabel}`)
    if (result.missing_private_values.length > 0) {
      toast.info(`${result.missing_private_values.length} private environment value(s) need setup`)
      setShowEnvDialog(true)
    }
  }

  const openExistingProjectFolder = async (path: string) => {
    const result = await api.openExistingProjectFolder(path)
    await finishLinkedProjectImport(result, 'folder')
  }

  const cloneProjectRepository = async (url: string, destination: string): Promise<CloneRepositoryResult> => {
    const result = await api.cloneProjectRepository(url, destination)
    if (result.mode === 'opened') await finishLinkedProjectImport(result, 'git')
    return result
  }

  const importRepositoryCandidate = async (path: string, candidate: string) => {
    const result = await api.importRepositoryCandidate(path, candidate)
    await finishLinkedProjectImport(result, 'git')
  }

  const initializeRepositoryProject = async (path: string, name: string) => {
    const result = await api.initializeRepositoryProject(path, name)
    await finishLinkedProjectImport(result, 'git')
  }

  const saveEnvironments = async (envs: any[], nextActiveEnvId?: string) => {
    if (!currentProjectId) { setShowEnvDialog(false); return }
    try {
      await api.updateEnvironments(currentProjectId, envs)
      if (nextActiveEnvId && nextActiveEnvId !== currentProject?.current_environment_id) {
        const data: any = await api.switchEnvironment(currentProjectId, nextActiveEnvId)
        if (data?.config) setConfig(data.config)
      }
      toast.success('Environments saved')
      await fetchAll()
    } catch (e: any) {
      toast.error(e?.message || 'Failed to save environments')
    }
    setShowEnvDialog(false)
  }

  const captureEnvironmentVariable = async (name: string, value: unknown) => {
    if (!currentProject || !currentEnv) throw new Error('Select an environment before capturing a variable')
    const serialized = typeof value === 'string' ? value : JSON.stringify(value)
    await api.captureEnvironmentVariable(currentProjectId, currentEnv.id, name, serialized)
    await fetchAll()
  }

  const saveGlobal = async (vars: Record<string, string>) => {
    try {
      await api.saveGlobal(vars)
      toast.success('Global variables saved')
      await fetchAll()
    } catch {
      setGlobalVariables(vars)
    }
    setShowGlobalDialog(false)
  }

  // ---- Endpoints --------------------------------------------------------
  // folderId is optional; guarded against click events being passed as the arg.
  const openNewEditor = (folderId?: string) => {
    setShowProjectSettings(false)
    setEditorTabs((state) => openNewTab(state, typeof folderId === 'string' ? folderId : null))
  }
  const openEdit = (id: string) => {
    setShowProjectSettings(false)
    setEditorTabs((state) => openEndpointTab(state, id))
  }
  // The editor confirms its own Back/Cancel; this only forgets the tab.
  const forgetTab = (key: string) => {
    setEditorTabs((state) => closeTab(state, key))
    setDirtyTabs(({ [key]: _closed, ...rest }) => rest)
  }
  const requestCloseTab = async (key: string) => {
    if (dirtyTabs[key] && !await confirm({
      title: 'Close without saving?',
      description: 'This request has edits that have not been saved. Closing the tab discards them.',
      confirmLabel: 'Discard changes',
      cancelLabel: 'Keep editing',
    })) return
    forgetTab(key)
  }
  const setTabDirty = (key: string, dirty: boolean) => {
    setDirtyTabs((current) => (Boolean(current[key]) === dirty ? current : { ...current, [key]: dirty }))
  }

  // Close tabs whose endpoint was deleted or moved out of the project.
  useEffect(() => {
    if (initializing) return
    setEditorTabs((state) => pruneTabs(state, new Set((config.tests as Endpoint[]).map((test) => test.id))))
  }, [config.tests, initializing])

  const tabLabels: Record<string, EditorTabLabel> = {}
  for (const tab of editorTabs.tabs) {
    const saved = tab.testId ? (config.tests as Endpoint[]).find((test) => test.id === tab.testId) : undefined
    tabLabels[tab.key] = saved ? { name: saved.name, method: saved.method } : { name: 'New endpoint' }
  }

  // Persist a reordered / moved items tree (drag-and-drop, folder ops).
  // Returns whether the save succeeded so callers can show their own toast.
  const saveItems = async (next: CollectionItem[]): Promise<boolean> => {
    if (!currentProjectId) return false
    const previousProjects = projects
    setProjects((current) => current.map((project) =>
      project.id === currentProjectId ? { ...project, items: next } : project,
    ))
    try {
      await api.updateProjectItems(currentProjectId, next)
      await fetchAll()
      return true
    } catch (e: any) {
      setProjects(previousProjects)
      toast.error(e?.message || 'Failed to save changes')
      return false
    }
  }

  const reorderProjects = async (projectIds: string[]) => {
    const previousProjects = projects
    const projectsById = new Map(projects.map((project) => [project.id, project]))
    setProjects(projectIds.flatMap((id) => {
      const project = projectsById.get(id)
      return project ? [project] : []
    }))
    try {
      await api.reorderProjects(projectIds)
      await fetchAll()
    } catch (error: any) {
      setProjects(previousProjects)
      toast.error(error?.message || 'Failed to reorder projects')
      await fetchAll()
    }
  }

  // Editor finished. `created` is set only for brand-new endpoints; if one was
  // targeted at a folder, drop it in there — otherwise just refresh.
  const handleEditorSave = async (created: Endpoint | undefined, folderId: string | null) => {
    if (created && folderId && currentProject) {
      const next = insertIntoFolder(currentProject.items || [], folderId, { ...created, type: 'request' } as CollectionItem)
      await saveItems(next)
      return
    }
    await fetchAll()
  }

  // Keep the secret in a private environment variable, never in the request itself.
  const createGatewayTestRequest = async (url: string, secret: string, model: string) => {
    if (!currentProject || !currentEnv) { toast.error('Open a project with an environment first'); return }
    try {
      await api.captureEnvironmentVariable(currentProjectId, currentEnv.id, 'gateway_api_key', secret)
      await api.createTest({
        name: 'AI gateway chat completion',
        url,
        method: 'POST',
        payload_type: 'json',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer {{gateway_api_key}}' },
        payload: { model, messages: [{ role: 'user', content: 'Reply with the word pong.' }] },
        assertions: [{ type: 'status', op: 'eq', value: 200 }, { type: 'jsonpath', path: 'choices.0.message.content', op: 'exists' }],
      } as Partial<Endpoint>)
      await fetchAll()
      toast.success('Added "AI gateway chat completion" to this project')
      appView.openWorkspace()
    } catch (e: any) {
      toast.error(e?.message || 'Failed to add the test request')
    }
  }

  const duplicateEndpoint = async (id: string) => {
    try { await api.duplicateTest(id); toast.success('Endpoint duplicated'); await fetchAll() }
    catch (e: any) { toast.error(e?.message || 'Failed to duplicate') }
  }

  const deleteEndpoint = async (id: string, name: string) => {
    if (!await confirm({
      title: `Delete “${name}”?`,
      description: 'This endpoint will be removed from the current project.',
      confirmLabel: 'Delete endpoint',
      detail: 'This action cannot be undone.',
    })) return
    try {
      await api.deleteTest(id)
      toast.success('Endpoint deleted')
      if (selectedTestId === id) setSelectedTestId(null)
      await fetchAll()
    } catch (e: any) { toast.error(e?.message || 'Failed to delete') }
  }

  // ---- Execution settings ----------------------------------------------
  const selectEndpoint = (id: string) => {
    setSelectedTestId(id)
    const ep = effectiveTests.find((t) => t.id === id) || (config.tests as any[]).find((t) => t.id === id)
    if (ep?.run_config) {
      setOverrideEnabled(true)
      setSettings(configToSettings(ep.run_config))
    } else {
      setOverrideEnabled(false)
      setSettings(globalSettings)
    }
  }

  const onSettingsChange = (s: ExecSettings) => {
    setSettings(s)
    if (!overrideEnabled) {
      setGlobalSettings(s)
      try { localStorage.setItem('exec_settings', JSON.stringify(s)) } catch {}
    }
  }

  const onToggleOverride = (on: boolean) => {
    setOverrideEnabled(on)
    if (!on) setSettings(globalSettings)
  }

  // Persist (or clear) a per-endpoint override before running.
  const persistOverride = async (ep: Endpoint, cfg: RunConfig) => {
    const target = overrideEnabled ? cfg : null
    if (JSON.stringify(ep.run_config ?? null) === JSON.stringify(target)) return
    try {
      await api.updateTest(ep.id, { ...ep, run_config: target })
      await fetchConfig()
    } catch {}
  }

  const runSelected = async (payload?: Record<string, unknown>) => {
    if (!selectedTestId) { toast.error('Select an endpoint first'); return }
    const ep = effectiveTests.find((t) => t.id === selectedTestId) || (config.tests as any[]).find((t) => t.id === selectedTestId)
    if (!ep) return

    // Scenario mode on the primary action targets only the selected endpoint.
    // The adjacent "Run project journey" action explicitly chains the project.
    if (payload?.__scenario) {
      if (!currentRun) revealResults('scenario')
      await scenario.start([toScenarioEndpoint(ep)], payload as unknown as ScenarioParams)
      return
    }

    const cfg = settingsToConfig(settings)
    await persistOverride(ep, cfg)
    if (!currentRun) revealResults('monitor')
    run.start(ep.id, ep.name, cfg, payload)
  }

  const runRow = (id: string) => {
    const ep = effectiveTests.find((t) => t.id === id) || (config.tests as any[]).find((t) => t.id === id)
    if (!ep) return
    selectEndpoint(id)
    const cfg = ep.run_config ? ep.run_config : settingsToConfig(globalSettings)
    if (!currentRun) revealResults('monitor')
    run.start(ep.id, ep.name, cfg)
  }

  const [quickEditId, setQuickEditId] = useState<string | null>(null)
  const quickEditEndpoint = quickEditId
    ? effectiveTests.find((test) => test.id === quickEditId) || (config.tests as Endpoint[]).find((test) => test.id === quickEditId) || null
    : null
  const saveQuickEdit = async (endpoint: Endpoint, send: boolean) => {
    try {
      await api.updateTest(endpoint.id, endpoint)
      await fetchAll()
    } catch (error: any) {
      toast.error(error?.message || 'Failed to save request')
      throw error
    }
    if (send) void sendRow(endpoint.id)
    else toast.success('Request saved')
  }

  const sendRow = async (id: string) => {
    const endpoint = effectiveTests.find((test) => test.id === id) || (config.tests as Endpoint[]).find((test) => test.id === id)
    if (!endpoint || sendingTestId) return
    const { projectId, environmentId } = runOwner
    const target = { endpointId: endpoint.id, endpointName: endpoint.name }
    revealResults('response')
    setSendState(projectId, { ...target, response: null, loading: true })
    try {
      const response = await api.sendOnce(id, { project_id: projectId, ...(environmentId ? { environment_id: environmentId } : {}) })
      setSendState(projectId, { ...target, response, loading: false })
    } catch (error: any) {
      setSendState(projectId, { ...target, loading: false, response: { ok: false, error: error?.message || 'Request failed', time_ms: 0 } })
    }
  }

  const captureSendVariable = async (name: string, path: string, value: unknown) => {
    if (!sendResult) return
    const endpoint = effectiveTests.find((test) => test.id === sendResult.endpointId)
      || (config.tests as Endpoint[]).find((test) => test.id === sendResult.endpointId)
    if (!endpoint) throw new Error('Endpoint is no longer available')
    const extractors = { ...(endpoint.extractors || {}), [name]: path }
    try {
      await api.updateTest(endpoint.id, { ...endpoint, extractors })
      await captureEnvironmentVariable(name, value)
      toast.success(`Captured {{${name}}} from ${path}`)
    } catch (error: any) {
      toast.error(error?.message || 'Failed to save extractor')
      throw error
    }
  }

  const captureSendExample = async (res: SendResponse) => {
    if (!sendResult) return
    const endpoint = effectiveTests.find((test) => test.id === sendResult.endpointId)
      || (config.tests as Endpoint[]).find((test) => test.id === sendResult.endpointId)
    if (!endpoint) throw new Error('Endpoint is no longer available')

    let bodyStr = ''
    if (res.json !== undefined && res.json !== null) {
      bodyStr = JSON.stringify(res.json, null, 2)
    } else if (typeof res.body === 'string') {
      bodyStr = res.body
    }
    const contentType = res.headers?.['content-type'] || res.headers?.['Content-Type'] || res.content_type || 'application/json'
    const newMock = captureExample(endpoint.mock_response, {
      status: res.status || 200,
      headers: {
        'Content-Type': contentType,
        ...(endpoint.mock_response?.headers || {}),
      },
      body: bodyStr,
    })

    try {
      await api.updateTest(endpoint.id, { ...endpoint, mock_response: newMock })
      await fetchAll()
      toast.success(`Saved response (${res.status || 200}) as documented example for "${endpoint.name}"`)
    } catch (error: any) {
      toast.error(error?.message || 'Failed to save example response')
      throw error
    }
  }

  const captureSendAssertions = async (res: SendResponse) => {
    if (!sendResult) return
    const endpoint = effectiveTests.find((test) => test.id === sendResult.endpointId)
      || (config.tests as Endpoint[]).find((test) => test.id === sendResult.endpointId)
    if (!endpoint) throw new Error('Endpoint is no longer available')

    const currentAssertions = [...(endpoint.assertions || [])]
    const added: any[] = []

    if (!currentAssertions.some((a) => a.type === 'status')) {
      const rule = { type: 'status', op: 'eq', value: res.status || 200, value_type: 'number' }
      currentAssertions.push(rule)
      added.push(rule)
    }

    if (!currentAssertions.some((a) => a.type === 'time_ms')) {
      const timeMs = res.time_ms || 200
      const budgetMs = Math.max(1000, Math.ceil((timeMs * 2.5) / 100) * 100)
      const rule = { type: 'time_ms', op: 'lt', value: budgetMs, value_type: 'number' }
      currentAssertions.push(rule)
      added.push(rule)
    }

    const contentType = res.headers?.['content-type'] || res.headers?.['Content-Type'] || res.content_type
    if (contentType && !currentAssertions.some((a) => a.type === 'header' && (a.name || '').toLowerCase() === 'content-type')) {
      const mime = contentType.toLowerCase().includes('json') ? 'application/json' : contentType.split(';')[0].trim()
      const rule = { type: 'header', name: 'content-type', op: 'contains', value: mime, value_type: 'string' }
      currentAssertions.push(rule)
      added.push(rule)
    }

    if (res.json && typeof res.json === 'object') {
      if (Array.isArray(res.json) && res.json.length > 0 && typeof res.json[0] === 'object' && res.json[0] !== null) {
        const firstKey = Object.keys(res.json[0])[0]
        if (firstKey && !currentAssertions.some((a) => a.type === 'jsonpath' && a.path === `body.0.${firstKey}`)) {
          const rule = { type: 'jsonpath', path: `body.0.${firstKey}`, op: 'exists' }
          currentAssertions.push(rule)
          added.push(rule)
        }
      } else if (!Array.isArray(res.json)) {
        const preferred = ['id', 'status', 'data', 'success', 'items', 'code']
        const chosen = preferred.find((k) => k in (res.json as Record<string, unknown>)) || Object.keys(res.json)[0]
        if (chosen && !currentAssertions.some((a) => a.type === 'jsonpath' && a.path === `body.${chosen}`)) {
          const rule = { type: 'jsonpath', path: `body.${chosen}`, op: 'exists' }
          currentAssertions.push(rule)
          added.push(rule)
        }
      }
    }

    try {
      await api.updateTest(endpoint.id, { ...endpoint, assertions: currentAssertions })
      await fetchAll()
      toast.success(`Generated ${added.length} test assertions for "${endpoint.name}"`)
    } catch (error: any) {
      toast.error(error?.message || 'Failed to save assertions')
      throw error
    }
  }

  const runAll = async (selectedMode?: TestMode, selectedParams?: ModeParams['params']) => {
    const preferences = loadTestModePreferences()
    const mode = selectedMode ?? preferences.selectedMode
    const modeParams = selectedParams ?? preferences.paramsByMode[mode]
    const tests = effectiveTests
    if (!tests.length) {
      toast.error('No endpoints to run')
      return
    }
    if (!await confirm({
      title: `Run all ${tests.length} endpoints?`,
      description: 'Beacon will run the entire project sequentially.',
      confirmLabel: mode === 'scenario' ? 'Start scenario' : 'Start run',
      tone: 'action',
      detail: 'Saved endpoint overrides take priority. Other endpoints use the global settings.',
    })) return
    if (mode === 'scenario') {
      if (!currentRun) revealResults('scenario')
      void scenario.start(tests.map(toScenarioEndpoint), modeParams as ScenarioParams)
      return
    }
    if (!currentRun) revealResults('monitor')
    run.startAll(
      tests.map((ep) => ({
        testId: ep.id,
        name: ep.name,
        cfg: ep.run_config ?? settingsToConfig(globalSettings),
        // Load mode uses cfg, so saved endpoint overrides win as the dialog promises.
        payload: mode === 'load' ? undefined : buildRunPayload(ep.id, mode, modeParams),
      })),
      { sourceType: 'run_all', targetName: `Run all · ${currentProject?.name || 'Project'}` },
    )
  }

  // Anonymous "app opened" ping (gated on the opt-out preference).
  useEffect(() => { track('app_started') }, [])

  const openNewEditorRef = useRef(openNewEditor)
  openNewEditorRef.current = openNewEditor

  // ⌘K / Ctrl+K toggles the command palette from anywhere; ⌘J / Ctrl+J toggles Beacon AI Agent; ⌘N / Ctrl+N creates an endpoint.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        setShowPalette((p) => !p)
      } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'j') {
        e.preventDefault()
        setShowAgent((a) => !a)
      } else if ((e.metaKey || e.ctrlKey) && !e.shiftKey && e.key.toLowerCase() === 'n'
        && !showProjectSettings && appView.view === 'workspace') {
        // The palette advertises ⌘N; each new endpoint opens in its own tab,
        // so in-progress edits elsewhere are kept.
        e.preventDefault()
        openNewEditorRef.current()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [showProjectSettings, appView.view])

  // Refetch when the window regains focus, so endpoints an AI agent created via
  // MCP (a separate process) show up when you switch back — without a manual
  // reload. Skipped while editing or running so it never clobbers live state.
  useEffect(() => {
    const onFocus = () => {
      if (document.visibilityState === 'visible' && !showEditor && !currentRun) {
        void fetchAll().catch(() => {})
      }
    }
    window.addEventListener('focus', onFocus)
    document.addEventListener('visibilitychange', onFocus)
    return () => {
      window.removeEventListener('focus', onFocus)
      document.removeEventListener('visibilitychange', onFocus)
    }
  }, [showEditor, Boolean(currentRun)])

  const paletteCommands: Command[] = [
    { id: 'new-endpoint', label: 'New endpoint', hint: '⌘N', icon: FilePlus, keywords: 'create request add', run: () => openNewEditor() },
    { id: 'new-folder', label: 'New folder', icon: FolderPlus, keywords: 'group', run: () => createFolder() },
    { id: 'new-project', label: 'New project', icon: FilePlus, keywords: 'workspace', run: () => setShowProjectDialog(true) },
    ...(selectedTestId ? [{ id: 'run-selected', label: `Run “${selectedName || 'selected'}”`, icon: Play, keywords: 'test load', run: () => runSelected() } as Command] : []),
    { id: 'run-all', label: 'Run all endpoints', icon: ListVideo, keywords: 'test load', run: () => runAll() },
    ...activeRuns.map((active): Command => ({ id: `stop-${active.projectId}`, label: `Stop run in ${active.projectName}`, icon: Square, keywords: 'cancel halt', run: () => void stopRun(active) })),
    { id: 'history', label: 'Open Run History', icon: HistoryIcon, keywords: 'runs past results', run: () => appView.openHistory() },
    { id: 'mcp', label: 'Open MCP Server', icon: PlugIcon, keywords: 'ai agent claude cursor', run: () => appView.openMcp() },
    { id: 'beacon-agent', label: 'Open Beacon AI Agent', hint: '⌘J', icon: BrainCircuit, keywords: 'ai agent brain assistant copilot debug chat', run: () => setShowAgent(true) },
    { id: 'gateway', label: 'Open AI Gateway', icon: BotIcon, keywords: 'llm proxy openai anthropic claude code keys', run: () => appView.openGateway() },
    { id: 'security', label: 'Open Security & Capture Proxy', icon: ShieldIcon, keywords: 'pentest audit findings proxy rewrite har', run: () => appView.openSecurity() },
    { id: 'cli', label: 'Open CLI guide', icon: SquareTerminal, keywords: 'terminal ci github actions headless', run: () => appView.openCli() },
    { id: 'settings', label: 'Open Settings', icon: SlidersHorizontal, keywords: 'preferences config', run: () => setShowSettings(true) },
    { id: 'environments', label: 'Manage environments', icon: Globe, keywords: 'env base url variables', run: () => setShowEnvDialog(true) },
    { id: 'global-vars', label: 'Global variables', icon: Braces, keywords: 'template', run: () => setShowGlobalDialog(true) },
    { id: 'import', label: 'Import project', icon: UploadIcon, keywords: 'postman json', run: () => setShowImportDialog(true) },
    ...(currentProject ? [
      { id: 'preview-apis', label: 'Preview APIs (Interactive HTML)', icon: Eye, keywords: 'docs html explorer swagger openapi preview', run: () => openExportDialog('html') } as Command,
      { id: 'export', label: 'Export project / OpenAPI / Postman', icon: DownloadIcon, keywords: 'save json html openapi postman markdown', run: () => openExportDialog('beacon') } as Command,
    ] : []),
    { id: 'theme', label: 'Toggle light / dark', icon: SunMoon, keywords: 'appearance mode', run: () => applyThemePref(resolveTheme() === 'dark' ? 'light' : 'dark') },
  ]

  const focusedEndpointId = editingId || selectedTestId
  const focusedEndpoint = focusedEndpointId
    ? (effectiveTests.find((t) => t.id === focusedEndpointId)
      || (config.tests as Endpoint[]).find((t) => t.id === focusedEndpointId)
      || null)
    : null

  const agentContext: AgentContextPayload = {
    view: showEditor ? 'editor' : appView.view,
    projectId: currentProjectId || null,
    projectName: currentProject?.name || null,
    baseUrl: config.base_url || null,
    environmentName: currentEnv?.name || null,
    selectedEndpointId: focusedEndpoint?.id || null,
    selectedEndpointName: focusedEndpoint?.name || null,
    selectedEndpointMethod: focusedEndpoint?.method || null,
    selectedEndpointUrl: focusedEndpoint?.url || null,
    selectedHistoryRunId: appView.view === 'history' ? (appView.runId || null) : null,
    lastSendResult: sendResult?.response
      ? {
          status_code: sendResult.response.status_code,
          elapsed_ms: Math.round(sendResult.response.elapsed_ms),
          ok: sendResult.response.ok,
          error: sendResult.response.error,
          body_preview: (sendResult.response.body || '').slice(0, 600),
          assertions_passed: sendResult.response.assertions?.filter((a) => a.passed).length,
          assertions_failed: sendResult.response.assertions?.filter((a) => !a.passed).length,
        }
      : null,
  }

  const agentOverlay = (
    <>
      <AgentTrigger
        open={showAgent}
        onClick={() => setShowAgent(true)}
        status={agentStatus}
        onAnchorChange={setAgentOrigin}
        layoutKey={`${appView.view}:${sidebarCollapsed}`}
        quiet={appView.view === 'workspace' && sidebarCollapsed}
        onAction={(action) => agentActionRef.current?.(action)}
      />
      <AgentDrawer
        open={showAgent}
        onOpenChange={setShowAgent}
        context={agentContext}
        onWorkspaceChanged={fetchAll}
        onOpenGateway={() => appView.openGateway()}
        onStatusChange={setAgentStatus}
        onActionReady={handleAgentActionReady}
        origin={agentOrigin}
      />
    </>
  )

  const runBar = <RunBar runs={activeRuns} onOpen={(active) => void openRun(active)} onStop={(active) => void stopRun(active)} />

  if (showIntro) {
    return <Onboarding onGetStarted={finishIntro} />
  }

  if (initializing || initializationError) {
    return <LoadingScreen error={initializationError} onRetry={() => setRetryToken((t) => t + 1)} />
  }

  if (appView.view === 'history') {
    return (
      <div className="app-surface animate-fade-in flex h-screen flex-col text-foreground">
        <WorkspaceTraceBackground />
        {runBar}
        <div className="min-h-0 flex-1">
        <HistoryPage
          projectId={currentProjectId}
          initialRunId={appView.runId}
          onBack={appView.openWorkspace}
        />
        </div>
        {agentOverlay}
      </div>
    )
  }

  if (appView.view === 'mcp') {
    return (
      <div className="app-surface animate-fade-in flex h-screen flex-col text-foreground">
        <WorkspaceTraceBackground />
        {runBar}
        <div className="min-h-0 flex-1">
        <McpPage onBack={appView.openWorkspace} />
        </div>
        {agentOverlay}
      </div>
    )
  }

  if (appView.view === 'gateway') {
    return (
      <div className="app-surface animate-fade-in flex h-screen flex-col text-foreground">
        <WorkspaceTraceBackground />
        {runBar}
        <div className="min-h-0 flex-1">
        <GatewayPage onBack={appView.openWorkspace} onCreateTestRequest={createGatewayTestRequest} />
        </div>
        {agentOverlay}
      </div>
    )
  }

  if (appView.view === 'security') {
    return (
      <div className="app-surface animate-fade-in flex h-screen flex-col text-foreground">
        <WorkspaceTraceBackground />
        {runBar}
        <div className="min-h-0 flex-1">
        <SecurityPage
          onBack={appView.openWorkspace}
          defaultTargetUrl={config.base_url || ''}
          projects={projects}
          currentProjectId={currentProjectId}
          currentEndpoints={config.tests || []}
        />
        </div>
        {agentOverlay}
      </div>
    )
  }

  if (appView.view === 'cli') {
    return (
      <div className="app-surface animate-fade-in flex h-screen flex-col text-foreground">
        <WorkspaceTraceBackground />
        {runBar}
        <div className="min-h-0 flex-1">
        <CliPage onBack={appView.openWorkspace} />
        </div>
        {agentOverlay}
      </div>
    )
  }

  return (
    <div className="app-surface flex h-screen flex-col text-foreground">
      <WorkspaceTraceBackground />
      {runBar}
      <div className="flex min-h-0 flex-1">
      <Sidebar
        projects={projects}
        currentProjectId={currentProjectId}
        config={config}
        collapsed={sidebarCollapsed}
        onToggleCollapse={() => setSidebarCollapsed((c) => { localStorage.setItem('sidebar_collapsed', String(!c)); return !c })}
        onSwitchProject={(id) => void switchProject(id)}
        runningProjectIds={activeRuns.map((active) => active.projectId)}
        unseenOutcomes={unseenOutcomes}
        onReorderProjects={(projectIds) => void reorderProjects(projectIds)}
        onNewProject={() => setShowProjectDialog(true)}
        onJoinProject={() => setShowJoinProjectDialog(true)}
        onAddSampleProject={addSampleProject}
        sampleProjectExists={hasJsonPlaceholderSample(projects)}
        sampleProjectBusy={sampleProjectBusy}
        onGlobalVars={() => setShowGlobalDialog(true)}
        onNewEndpoint={openNewEditor}
        onOpenMcp={() => appView.openMcp()}
        onOpenCli={() => appView.openCli()}
        onOpenGateway={() => appView.openGateway()}
        onOpenSecurity={() => appView.openSecurity()}
        onOpenHistory={() => appView.openHistory()}
        activeView={appView.view}
      />

      <div className="flex-1 flex flex-col overflow-hidden">
        <Header
          currentProject={currentProject}
          baseUrl={config.base_url}
          sharingStatus={sharingStatus}
          onProjectSettings={() => setShowProjectSettings(true)}
          onSwitchEnv={(id) => void switchEnv(id)}
          onManageEnv={() => setShowEnvDialog(true)}
          onOpenAgent={() => setShowAgent(true)}
          onOpenSettings={() => setShowSettings(true)}
          onOpenPalette={() => setShowPalette(true)}
        />

        {editorTabs.tabs.length > 0 && !showProjectSettings && (
          <EditorTabBar
            tabs={editorTabs.tabs}
            activeKey={editorTabs.activeKey}
            labels={tabLabels}
            dirty={dirtyTabs}
            onActivate={(key) => setEditorTabs((state) => activateTab(state, key))}
            onClose={(key) => void requestCloseTab(key)}
            onNew={() => openNewEditor()}
          />
        )}
        <div className={`flex-1 overflow-auto ${showEditor && !showProjectSettings ? 'px-1 pb-4' : 'p-4 space-y-4'}`}>
          {/* Background tabs stay mounted (hidden) so their drafts survive. */}
          {editorTabs.tabs.map((tab) => (
            <div key={tab.key} hidden={showProjectSettings || tab.key !== editorTabs.activeKey}>
              <EndpointEditor
                testId={tab.testId}
                config={config}
                projectId={currentProject?.id}
                currentProjectName={currentProject?.name}
                currentEnvName={currentEnv?.name}
                onCaptureVariable={captureEnvironmentVariable}
                onClose={() => forgetTab(tab.key)}
                onSave={(created) => handleEditorSave(created, tab.folderId)}
                active={!showProjectSettings && tab.key === editorTabs.activeKey}
                onDirtyChange={(dirty) => setTabDirty(tab.key, dirty)}
              />
            </div>
          ))}
          {showProjectSettings ? (
            <ProjectSettingsPage
              onBack={() => setShowProjectSettings(false)}
              project={currentProject}
              sharingStatus={sharingStatus}
              sharingStatusLoading={sharingStatusLoading}
              onSharingStatusChange={setSharingStatus}
              onSave={saveProjectSettings}
              onDelete={deleteProject}
              onProjectListChange={fetchAll}
            />
          ) : showEditor ? null : (
            <>
              <ExecutionControls
                settings={settings}
                onChange={onSettingsChange}
                status={run.status}
                selectedName={selectedName}
                hasSelection={!!selectedTestId}
                endpointCount={effectiveTests.length}
                overrideEnabled={overrideEnabled}
                onToggleOverride={onToggleOverride}
                onRun={runSelected}
                onRunAll={runAll}
                onStop={() => void stopCurrentRun()}
                selectedTestId={selectedTestId}
                selectedTargetType={selectedTargetType}
                scenarioBusy={scenarioBusy}
                blockedReason={runBlockedReason}
                onModeChange={setTestMode}
                testData={testData}
                onTestDataChange={setTestData}
              />

              <EndpointTable
                tests={effectiveTests}
                items={projectItems}
                selectedId={selectedTestId}
                runningTestId={run.runningTestId}
                runStatus={run.status}
                runDisabled={Boolean(currentRun)}
                onSelect={selectEndpoint}
                onNew={openNewEditor}
                onNewFolder={createFolder}
                onEdit={openEdit}
                onQuickEdit={setQuickEditId}
                onDuplicate={duplicateEndpoint}
                onDelete={deleteEndpoint}
                onRunRow={runRow}
                onSendRow={(id) => void sendRow(id)}
                sendingTestId={sendingTestId}
                onRunFolder={runFolder}
                onRunScenario={runFolderAsScenario}
                onNewInFolder={(fid) => openNewEditor(fid)}
                onRenameFolder={renameFolder}
                onDuplicateFolder={duplicateFolderAction}
                onDeleteFolder={deleteFolder}
                onReorder={saveItems}
                onPreviewApis={() => openExportDialog('html')}
              />
            </>
          )}
        </div>
        {!showProjectSettings && !showEditor && (
          <ResultsPanel
            active={resultsTab}
            onActiveChange={setResultsTab}
            open={resultsOpen}
            onOpenChange={setResultsOpen}
            tabs={[
              {
                id: 'monitor',
                label: 'Live monitor',
                busy: run.status === 'running',
                content: (
                  <LiveMonitor
                    key={currentProjectId}
                    chartPoints={run.chartPoints}
                    logs={run.logs}
                    responses={run.responses}
                    stats={run.stats}
                    status={run.status}
                    maxRequests={run.runQueue ? run.totalMaxRequests : run.maxRequests}
                    runQueue={run.runQueue}
                    runningName={run.runningName}
                    onClear={run.clear}
                    onViewHistory={run.lastHistoryId ? () => appView.openHistory(run.lastHistoryId) : undefined}
                  />
                ),
              },
              {
                id: 'scenario',
                label: 'Scenario',
                busy: scenario.busy,
                content: scenario.plan || scenario.result || (testMode === 'scenario' && effectiveTests.length > 1) ? (
                  <ScenarioMonitor
                    busy={scenario.busy}
                    plan={scenario.plan}
                    result={scenario.result}
                    live={scenario.live}
                    endpoints={scenario.endpoints}
                    preview={testMode !== 'scenario' ? [] : effectiveTests.map((test) => ({ id: test.id, name: test.name, method: test.method, targetType: test.target_type === 'web' ? 'web' as const : 'api' as const }))}
                    onClear={scenario.clear}
                  />
                ) : (
                  <p className="grid h-full place-items-center p-6 text-center text-xs text-muted-foreground">Run a scenario to see each step here.</p>
                ),
              },
              {
                id: 'response',
                label: 'Response',
                busy: sendingTestId !== null,
                content: sendResult ? (
                  <SendResponsePanel
                    endpointName={sendResult.endpointName}
                    response={sendResult.response}
                    loading={sendingTestId !== null}
                    extractors={(effectiveTests.find((test) => test.id === sendResult.endpointId)
                      || (config.tests as Endpoint[]).find((test) => test.id === sendResult.endpointId))?.extractors}
                    onExtract={captureSendVariable}
                    onSetAsExample={captureSendExample}
                    onGenerateAssertions={captureSendAssertions}
                    onClose={() => setSendState(currentProjectId, null)}
                  />
                ) : (
                  <p className="grid h-full place-items-center p-6 text-center text-xs text-muted-foreground">Send a request to inspect its response here.</p>
                ),
              },
            ]}
          />
        )}
      </div>

      </div>

      {/* Dialogs */}
      <ProjectDialog open={showProjectDialog} onOpenChange={setShowProjectDialog} onCreate={createProject} />
      <JoinLocalProjectDialog open={showJoinProjectDialog} onOpenChange={setShowJoinProjectDialog} onJoined={fetchAll} />
      <ImportDialog
        open={showImportDialog}
        onOpenChange={setShowImportDialog}
        onImport={doImport}
        onPreview={api.previewProjectImport}
        fetchTemplate={api.projectTemplate}
        onOpenExistingFolder={openExistingProjectFolder}
        onCloneRepository={cloneProjectRepository}
        onImportRepositoryCandidate={importRepositoryCandidate}
        onInitializeRepository={initializeRepositoryProject}
        onRefreshAll={fetchAll}
      />
      <EnvironmentsDialog open={showEnvDialog} onOpenChange={setShowEnvDialog} project={currentProject} activeEnvId={currentProject?.current_environment_id} onSave={saveEnvironments} />
      <GlobalVarsDialog open={showGlobalDialog} onOpenChange={setShowGlobalDialog} initial={globalVariables} onSave={saveGlobal} />
      <ExportDialog open={showExportDialog} onOpenChange={setShowExportDialog} project={currentProject} config={config} initialFormat={exportInitialFormat} />
      <SettingsDialog open={showSettings} onOpenChange={setShowSettings} onOpenMcp={() => appView.openMcp()} />
      <CommandPalette open={showPalette} onOpenChange={setShowPalette} commands={paletteCommands} />
      {confirmationDialog}
      <QuickEditDialog endpoint={quickEditEndpoint} onOpenChange={(open) => { if (!open) setQuickEditId(null) }} onSave={saveQuickEdit} />
      <TokenAutocomplete variables={config.variables || {}} />
      {agentOverlay}
    </div>
  )
}

export default App
