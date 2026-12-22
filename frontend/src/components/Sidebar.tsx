import { useEffect, useRef, useState } from 'react'
import { Button } from './ui/button'
import { Plus, Globe, PanelLeftClose, PanelLeftOpen, FileStack, Sparkles, Plug, History, GripVertical, Radio, SquareTerminal, Bot, ShieldCheck, Loader2, CheckCircle2, AlertCircle, CircleStop } from 'lucide-react'
import { Project, TestConfig } from '../types'
import { BrandMark } from './BrandMark'
import { useAppVersion } from '../hooks/useAppVersion'
import { cn } from '@/lib/utils'
import { ProjectRunHover } from './ProjectRunHover'
import type { ActiveRun, RunOutcome } from '../lib/runSession'

interface Props {
  projects: Project[]
  currentProjectId: string
  config: TestConfig
  collapsed: boolean
  onToggleCollapse: () => void
  onSwitchProject: (id: string) => void
  onReorderProjects: (projectIds: string[]) => void
  onNewProject: () => void
  onJoinProject: () => void
  onAddSampleProject: () => void
  sampleProjectExists: boolean
  sampleProjectBusy: boolean
  onGlobalVars: () => void
  onNewEndpoint: () => void
  onOpenMcp?: () => void
  onOpenCli?: () => void
  onOpenGateway?: () => void
  onOpenSecurity?: () => void
  onOpenHistory: () => void
  /** Runs in progress, at most one per project. */
  activeRuns: ActiveRun[]
  onOpenRun: (run: ActiveRun) => void
  onStopRun: (run: ActiveRun) => void
  /** Runs that ended while their project was not open. */
  unseenOutcomes?: Record<string, RunOutcome>
  activeView?: 'workspace' | 'history' | 'mcp' | 'cli' | 'gateway' | 'security'
}

const OUTCOME_MARK = {
  finished: { icon: CheckCircle2, label: 'Run finished', className: 'text-emerald-600 dark:text-emerald-400' },
  failed: { icon: AlertCircle, label: 'Run finished with errors', className: 'text-red-600 dark:text-red-400' },
  stopped: { icon: CircleStop, label: 'Run stopped', className: 'text-amber-600 dark:text-amber-400' },
} as const

/** Run state of a project: an icon with a label, so it never relies on color alone. */
function RunMark({ running, outcome, compact = false }: { running: boolean; outcome?: RunOutcome; compact?: boolean }) {
  const mark = running
    ? { icon: Loader2, label: 'Running', className: 'text-emerald-600 dark:text-emerald-400' }
    : outcome ? OUTCOME_MARK[outcome] : null
  if (!mark) return null
  const Icon = mark.icon
  return (
    <span
      role="img"
      aria-label={mark.label}
      title={running ? undefined : mark.label}
      className={cn('shrink-0', mark.className, compact && 'absolute -right-1 -top-1 rounded-full bg-background p-0.5')}
    >
      <Icon className={cn('h-3.5 w-3.5', running && 'animate-spin motion-reduce:animate-none')} />
    </span>
  )
}

export function Sidebar({
  projects, currentProjectId, config, collapsed, onToggleCollapse,
  onReorderProjects,
  onSwitchProject, onNewProject, onJoinProject, onAddSampleProject, sampleProjectExists, sampleProjectBusy,
  onGlobalVars, onNewEndpoint,
  onOpenMcp, onOpenCli, onOpenGateway, onOpenSecurity, onOpenHistory, activeView = 'workspace',
  activeRuns, onOpenRun, onStopRun, unseenOutcomes = {},
}: Props) {
  const version = useAppVersion()
  const [draggedProjectId, setDraggedProjectId] = useState<string | null>(null)
  const [projectDrop, setProjectDrop] = useState<{ id: string; after: boolean } | null>(null)
  const draggedProjectIdRef = useRef<string | null>(null)
  const projectDropRef = useRef<{ id: string; after: boolean } | null>(null)
  const projectPointerRef = useRef<{ id: string; x: number; y: number; active: boolean } | null>(null)

  const clearProjectDrag = () => {
    draggedProjectIdRef.current = null
    projectDropRef.current = null
    setDraggedProjectId(null)
    setProjectDrop(null)
  }

  const commitProjectDrag = (target: { id: string; after: boolean } | null) => {
    const dragId = draggedProjectIdRef.current
    const targetId = target?.id
    const after = target?.after ?? false
    clearProjectDrag()
    if (!dragId || !targetId || dragId === targetId) return
    const ids = projects.map((project) => project.id).filter((id) => id !== dragId)
    const targetIndex = ids.indexOf(targetId)
    ids.splice(targetIndex + (after ? 1 : 0), 0, dragId)
    onReorderProjects(ids)
  }
  const startProjectPointer = (event: React.PointerEvent, id: string) => {
    if (event.button !== 0) return
    projectPointerRef.current = { id, x: event.clientX, y: event.clientY, active: false }
  }
  useEffect(() => {
    const move = (event: PointerEvent) => {
      const pointer = projectPointerRef.current
      if (!pointer) return
      if (!pointer.active && Math.hypot(event.clientX - pointer.x, event.clientY - pointer.y) < 5) return
      if (!pointer.active) {
        pointer.active = true
        draggedProjectIdRef.current = pointer.id
        setDraggedProjectId(pointer.id)
      }
      const element = document.elementFromPoint(event.clientX, event.clientY)
      const row = element?.closest<HTMLElement>('[data-project-drop-id]')
      const targetId = row?.dataset.projectDropId
      if (!row || !targetId || targetId === pointer.id) return
      const rect = row.getBoundingClientRect()
      const target = { id: targetId, after: event.clientY > rect.top + rect.height / 2 }
      projectDropRef.current = target
      setProjectDrop(target)
    }
    const end = () => {
      const pointer = projectPointerRef.current
      projectPointerRef.current = null
      if (pointer?.active) commitProjectDrag(projectDropRef.current)
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', end)
    window.addEventListener('pointercancel', end)
    return () => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', end)
      window.removeEventListener('pointercancel', end)
    }
  }, [projects])
  const projectDropClass = (id: string) => projectDrop?.id === id
    ? projectDrop.after
      ? 'shadow-[inset_0_-2px_0_0_theme(colors.cyan.500)]'
      : 'shadow-[inset_0_2px_0_0_theme(colors.cyan.500)]'
    : ''

  // One persistent <aside> whose WIDTH animates between rail and full — so
  // collapse/expand glides instead of snapping between two separate trees.
  return (
    <aside
      className={cn(
        'sidebar-surface relative flex shrink-0 flex-col overflow-hidden border-r border-border animate-sidebar-in',
        'transition-[width] duration-300 ease-[cubic-bezier(0.22,0.85,0.25,1)] motion-reduce:transition-none',
        collapsed ? 'w-14' : 'w-64',
      )}
    >
      {collapsed ? (
        <div className="flex h-full w-14 flex-col items-center gap-1.5 py-2.5">
        <Button size="icon" variant="ghost" className="h-8 w-8" title="Expand sidebar" onClick={onToggleCollapse}>
          <PanelLeftOpen className="h-4 w-4" />
        </Button>
        <BrandMark size="sm" className="my-1" />

        <div className="w-8 border-t border-border my-1" />

        <Button size="icon" variant="ghost" className="h-8 w-8" title="New project" onClick={onNewProject}>
          <Plus className="h-4 w-4" />
        </Button>
        <Button size="icon" variant="ghost" className="h-8 w-8" title="Join local project" onClick={onJoinProject}>
          <Radio className="h-4 w-4" />
        </Button>
        <Button size="icon" variant={activeView === 'history' ? 'secondary' : 'ghost'} className="h-8 w-8" title="Run history" onClick={onOpenHistory}>
          <History className="h-4 w-4" />
        </Button>

        <div className="flex-1 w-full overflow-auto flex flex-col items-center gap-1 px-1">
          {projects.map((p) => {
            const active = p.id === currentProjectId
            const run = activeRuns.find((item) => item.projectId === p.id)
            return (
              <ProjectRunHover key={p.id} run={run} onOpen={onOpenRun} onStop={onStopRun}>
                <button
                  data-project-drop-id={p.id}
                  onPointerDown={(event) => startProjectPointer(event, p.id)}
                  onClick={() => onSwitchProject(p.id)}
                  title={run ? undefined : p.name}
                  aria-label={p.name}
                  className={`relative h-9 w-9 cursor-grab rounded-lg text-xs font-semibold uppercase transition-all flex items-center justify-center active:scale-95 ${projectDropClass(p.id)} ${draggedProjectId === p.id ? 'opacity-40' : ''} ${
                    active ? 'bg-primary text-primary-foreground shadow-sm animate-nav-pop' : 'hover:bg-muted text-muted-foreground'
                  }`}
                >
                  {active && <span className="absolute -left-1.5 h-5 w-1 rounded-full bg-cyan-400" />}
                  {p.name.trim().charAt(0) || '?'}
                  <RunMark running={Boolean(run)} outcome={unseenOutcomes[p.id]} compact />
                </button>
              </ProjectRunHover>
            )
          })}
        </div>

        <div className="w-8 border-t border-border my-1" />
        <Button size="icon" variant="ghost" className="h-8 w-8" title="Global variables" onClick={onGlobalVars}>
          <Globe className="h-4 w-4" />
        </Button>
        <Button size="icon" variant="default" className="h-8 w-8" title="New endpoint" onClick={onNewEndpoint}>
          <FileStack className="h-4 w-4" />
        </Button>

        {onOpenMcp && (
          <Button size="icon" variant="ghost" className="h-8 w-8" title="MCP Server (any AI client)" onClick={onOpenMcp}>
            <Plug className="h-4 w-4" />
          </Button>
        )}
        {onOpenCli && (
          <Button size="icon" variant={activeView === 'cli' ? 'secondary' : 'ghost'} className="h-8 w-8" title="Beacon CLI" onClick={onOpenCli}>
            <SquareTerminal className="h-4 w-4" />
          </Button>
        )}
        {onOpenGateway && (
          <Button size="icon" variant={activeView === 'gateway' ? 'secondary' : 'ghost'} className="h-8 w-8" title="AI Gateway" onClick={onOpenGateway}>
            <Bot className="h-4 w-4" />
          </Button>
        )}
        {onOpenSecurity && (
          <Button size="icon" variant={activeView === 'security' ? 'secondary' : 'ghost'} className="h-8 w-8" title="Security Audit & Capture Proxy" onClick={onOpenSecurity}>
            <ShieldCheck className="h-4 w-4" />
          </Button>
        )}
        </div>
      ) : (
        <div className="flex h-full w-64 flex-col">
      <div className="flex h-12 shrink-0 items-center gap-2 border-b border-border px-3">
        <a href="#" className="flex min-w-0 flex-1 items-center gap-2 transition-opacity hover:opacity-90" title="Go to home page">
          <BrandMark size="sm" />
          <h1 className="truncate text-sm font-extrabold leading-none tracking-tight">Beacon</h1>
        </a>
        <Button size="icon" variant="ghost" className="h-7 w-7 shrink-0" title="Collapse sidebar" onClick={onToggleCollapse}>
          <PanelLeftClose className="h-3.5 w-3.5" />
        </Button>
      </div>

      <div className="flex items-center justify-between px-3 pb-1 pt-2.5">
        <div className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">Projects</div>
        <div className="flex items-center gap-0.5">
          <Button size="icon" variant={activeView === 'history' ? 'secondary' : 'ghost'} className="h-6 w-6" title="Run history" onClick={onOpenHistory}><History className="h-3.5 w-3.5" /></Button>
          <Button size="icon" variant="ghost" className="h-6 w-6" title="Join local project" onClick={onJoinProject}><Radio className="h-3.5 w-3.5" /></Button>
          <Button size="icon" variant="ghost" className="h-6 w-6" title="New project" onClick={onNewProject}><Plus className="h-3.5 w-3.5" /></Button>
        </div>
      </div>
      <div className="min-h-[60px] flex-1 space-y-1 overflow-auto px-2">
        {projects.length === 0 && (
          <div className="rounded-md border border-dashed border-border px-3 py-3 text-xs text-muted-foreground">No projects yet.</div>
        )}
        {projects.map((p) => {
          const active = p.id === currentProjectId
          const run = activeRuns.find((item) => item.projectId === p.id)
          return (
            <ProjectRunHover key={p.id} run={run} onOpen={onOpenRun} onStop={onStopRun}>
              <button
                data-project-drop-id={p.id}
                onPointerDown={(event) => startProjectPointer(event, p.id)}
                onClick={() => onSwitchProject(p.id)}
                className={`group relative flex w-full cursor-grab items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors active:scale-[0.99] ${projectDropClass(p.id)} ${draggedProjectId === p.id ? 'opacity-40' : ''} ${
                  active ? 'bg-cyan-500/10 text-foreground font-semibold ring-1 ring-inset ring-cyan-500/25 animate-nav-pop' : 'text-foreground hover:bg-muted'
                }`}
              >
                {active && <span className="absolute bottom-1.5 left-0 top-1.5 w-0.5 rounded-r-full bg-cyan-400" />}
                <GripVertical className="h-3.5 w-3.5 shrink-0 text-muted-foreground/40 opacity-0 transition-opacity group-hover:opacity-100" />
                <span className={`flex h-7 w-7 shrink-0 items-center justify-center rounded text-[10px] font-bold uppercase ${
                  active ? 'bg-cyan-500/15 text-cyan-700 dark:text-cyan-300' : 'bg-muted text-muted-foreground group-hover:text-foreground'
                }`}>
                  {p.name.trim().charAt(0) || '?'}
                </span>
                <span className="min-w-0 flex-1 truncate leading-tight">{p.name}</span>
                <RunMark running={Boolean(run)} outcome={unseenOutcomes[p.id]} />
                {active && (
                  <span className="shrink-0 font-mono text-[10px] text-muted-foreground">{config.tests.length}</span>
                )}
              </button>
            </ProjectRunHover>
          )
        })}
      </div>
      {!sampleProjectExists && (
        <div className="shrink-0 border-t border-border px-2 py-1.5">
          <Button
            variant="outline"
            size="sm"
            className="h-7 w-full justify-start gap-1.5 px-2 text-[10px]"
            onClick={onAddSampleProject}
            disabled={sampleProjectBusy}
          >
            <Sparkles className="h-3 w-3 shrink-0 text-cyan-500" />
            {sampleProjectBusy ? 'Adding Sample…' : 'Add Sample'}
          </Button>
        </div>
      )}

      {/* Home of the floating AI agent, so it never sits on top of a control. */}
      <div data-agent-dock aria-hidden="true" className="h-[88px] shrink-0 border-t border-border bg-muted/15" />
      <div className="shrink-0 space-y-2 border-t border-border bg-muted/15 p-2.5">
        <Button onClick={onNewEndpoint} className="h-8 w-full gap-1.5 px-2 text-xs" size="sm">
          <Plus className="h-3.5 w-3.5" /> New endpoint
        </Button>

        <div className="flex items-center gap-0.5">
          <Button size="icon" variant="ghost" className="h-7 w-7" title="Global variables" onClick={onGlobalVars}>
            <Globe className="h-3.5 w-3.5" />
          </Button>
          {onOpenMcp && (
            <Button size="icon" variant="ghost" className="h-7 w-7" title="MCP Server" onClick={onOpenMcp}>
              <Plug className="h-3.5 w-3.5" />
            </Button>
          )}
          {onOpenCli && (
            <Button size="icon" variant={activeView === 'cli' ? 'secondary' : 'ghost'} className="h-7 w-7" title="Beacon CLI" onClick={onOpenCli}>
              <SquareTerminal className="h-3.5 w-3.5" />
            </Button>
          )}
          {onOpenGateway && (
            <Button size="icon" variant={activeView === 'gateway' ? 'secondary' : 'ghost'} className="h-7 w-7" title="AI Gateway" onClick={onOpenGateway}>
              <Bot className="h-3.5 w-3.5" />
            </Button>
          )}
          {onOpenSecurity && (
            <Button size="icon" variant={activeView === 'security' ? 'secondary' : 'ghost'} className="h-7 w-7" title="Security Audit & Capture Proxy" onClick={onOpenSecurity}>
              <ShieldCheck className="h-3.5 w-3.5" />
            </Button>
          )}
          <span className="ml-auto pr-1 text-[9px] text-muted-foreground/70">
            {version ? `v${version}` : ''}
          </span>
        </div>
      </div>
        </div>
      )}
    </aside>
  )
}
