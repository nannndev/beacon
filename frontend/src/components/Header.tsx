import { Button } from './ui/button'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from './ui/select'
import { ThemeToggle } from './ThemeToggle'
import {
  Settings,
  SlidersHorizontal,
  Radio,
  AlertTriangle,
  Database,
  Search,
  BrainCircuit,
} from 'lucide-react'
import { Project, SharingStatus } from '../types'
import { BrandMark } from './BrandMark'

interface Props {
  currentProject?: Project
  baseUrl?: string
  sharingStatus?: SharingStatus | null
  onProjectSettings: () => void
  onSwitchEnv?: (envId: string) => void
  onManageEnv?: () => void
  onOpenPalette?: () => void
  onOpenAgent?: () => void
  onOpenSettings: () => void
}

export function Header({
  currentProject,
  baseUrl,
  sharingStatus,
  onProjectSettings,
  onSwitchEnv,
  onManageEnv,
  onOpenPalette,
  onOpenAgent,
  onOpenSettings,
}: Props) {
  const connectionProblem = ['host_offline', 'access_expired', 'identity_changed', 'conflict'].includes(
    sharingStatus?.member?.connection_state || '',
  )
  const activeEnv = currentProject?.environments?.find(
    (e) => e.id === currentProject?.current_environment_id,
  )
  const varCount = Object.keys(activeEnv?.variables || {}).filter(Boolean).length

  return (
    <div className="border-b border-border px-4 sm:px-6 py-2.5 flex flex-wrap items-center justify-between gap-3 bg-background/95 backdrop-blur">
      <div className="flex items-center gap-3 min-w-0">
        <BrandMark size="sm" className="hidden sm:block" />
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <h2 className="font-semibold text-base sm:text-lg leading-tight truncate">
              {currentProject?.name || 'Beacon workspace'}
            </h2>
            <button
              type="button"
              onClick={onProjectSettings}
              disabled={!currentProject}
              className="rounded-md p-1 text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-40"
              title="Project settings"
              aria-label="Project settings"
            >
              <Settings className="h-3.5 w-3.5" />
            </button>
          </div>
          <div className="flex flex-wrap items-center gap-2 mt-0.5">
            {onManageEnv && currentProject ? (
              <div className="flex items-center gap-1.5">
                <Select value={activeEnv?.id || ''} onValueChange={(id) => { if (id) onSwitchEnv?.(id) }}>
                  <SelectTrigger className="h-7 w-auto min-w-[110px] gap-1.5 px-2 text-[11px]" aria-label="Environment">
                    <Database className="h-3 w-3 text-emerald-500" />
                    <SelectValue placeholder="No environment" />
                  </SelectTrigger>
                  <SelectContent>
                    {(currentProject.environments || []).map((env) => (
                      <SelectItem key={env.id} value={env.id}>{env.name}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <button
                  type="button"
                  onClick={onManageEnv}
                  className="inline-flex h-7 items-center gap-1.5 rounded-md border border-border/80 bg-muted/40 px-2 text-[11px] text-muted-foreground transition-colors hover:border-cyan-500/40 hover:text-foreground"
                  title="Manage environments & variables"
                  aria-label="Manage environments and variables"
                >
                  <span className="max-w-[260px] truncate font-mono text-[10px]">
                    {baseUrl || activeEnv?.base_url || 'Set base URL'}
                  </span>
                  {varCount > 0 && (
                    <span className="shrink-0 rounded bg-cyan-500/10 px-1 font-mono text-[9px] text-cyan-600 dark:text-cyan-400">
                      {varCount} {varCount === 1 ? 'var' : 'vars'}
                    </span>
                  )}
                </button>
              </div>
            ) : (
              <p className="text-xs text-muted-foreground">
                {currentProject?.name || 'No project selected'} / illuminate every API call
              </p>
            )}
            {sharingStatus?.sharing_enabled ? (
              <button
                type="button"
                onClick={onProjectSettings}
                className={
                  connectionProblem
                    ? 'inline-flex items-center gap-1 rounded border border-red-500/30 bg-red-500/10 px-1.5 py-0.5 font-mono text-[9px] font-semibold text-red-600 transition-colors hover:bg-red-500/15 dark:text-red-400'
                    : 'inline-flex items-center gap-1 rounded border border-blue-500/25 bg-blue-500/10 px-1.5 py-0.5 font-mono text-[9px] font-semibold text-blue-600 transition-colors hover:bg-blue-500/15 dark:text-blue-400'
                }
                title="This project source is shared locally"
              >
                {connectionProblem ? <AlertTriangle className="h-2.5 w-2.5" /> : <Radio className="h-2.5 w-2.5" />}
                {sharingStatus.member?.connection_state === 'conflict'
                  ? 'Sync conflict'
                  : sharingStatus.member?.connection_state === 'access_expired'
                  ? 'Rejoin required'
                  : sharingStatus.member?.connection_state === 'host_offline'
                  ? 'Host offline'
                  : sharingStatus.member?.connection_state === 'identity_changed'
                  ? 'Identity changed'
                  : `Shared r${sharingStatus.revision}`}
              </button>
            ) : null}
          </div>
        </div>
      </div>

      <div className="flex items-center gap-2">
        {onOpenPalette && (
          <Button
            variant="outline"
            size="sm"
            className="hidden xl:inline-flex h-8 gap-2 px-2.5 text-xs text-muted-foreground hover:text-foreground"
            onClick={onOpenPalette}
            title="Open Command Palette (⌘K)"
          >
            <Search className="h-3.5 w-3.5 opacity-70" />
            <span>Commands</span>
            <kbd className="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">⌘K</kbd>
          </Button>
        )}

        {onOpenAgent && (
          <Button
            variant="secondary"
            size="sm"
            className="h-8 gap-1.5 border border-primary/30 bg-primary/10 font-medium text-primary hover:bg-primary/20"
            onClick={onOpenAgent}
            title="Beacon AI Agent (⌘J)"
          >
            <BrainCircuit className="h-3.5 w-3.5" />
            <span className="hidden sm:inline">Beacon AI</span>
          </Button>
        )}
        <Button
          variant="ghost"
          size="icon"
          className="h-8 w-8"
          onClick={onOpenSettings}
          title="Settings"
          aria-label="Settings"
        >
          <SlidersHorizontal className="h-4 w-4 opacity-70" />
        </Button>
        <ThemeToggle />
      </div>
    </div>
  )
}
