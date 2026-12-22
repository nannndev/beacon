import { useState } from 'react'
import { ChevronDown, ChevronUp, Loader2, Square } from 'lucide-react'
import { Button } from './ui/button'
import type { ActiveRun } from '../lib/runSession'

interface Props {
  runs: ActiveRun[]
  onOpen: (run: ActiveRun) => void
  onStop: (run: ActiveRun) => void
}

const spinner = <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-emerald-600 motion-reduce:animate-none dark:text-emerald-400" aria-hidden="true" />

function describe(run: ActiveRun) {
  return `${run.name} is ${run.stopping ? 'stopping' : 'running'} in ${run.projectName}`
}

function RunRow({ run, onOpen, onStop }: { run: ActiveRun; onOpen: () => void; onStop: () => void }) {
  const progress = run.total > 0 ? Math.min(100, (run.done / run.total) * 100) : 0
  const label = `${run.name} in ${run.projectName}`
  return (
    <div className="relative flex h-10 shrink-0 items-center gap-3 px-4">
      {spinner}
      <span className="shrink-0 font-semibold">{run.stopping ? 'Stopping' : 'Running'}</span>
      <span className="min-w-0 truncate">
        <span className="text-muted-foreground">{run.projectName} / </span>
        <span className="font-medium">{run.name}</span>
      </span>
      <span className="shrink-0 font-mono tabular-nums text-muted-foreground">
        {run.done.toLocaleString()}{run.total > 0 && ` / ${run.total.toLocaleString()}`}
      </span>
      <span className={`shrink-0 font-mono tabular-nums ${run.errors > 0 ? 'text-red-600 dark:text-red-400' : 'text-muted-foreground'}`}>
        {run.errors.toLocaleString()} {run.errors === 1 ? 'error' : 'errors'}
      </span>
      <div className="ml-auto flex shrink-0 items-center gap-1.5">
        <Button size="sm" variant="outline" className="h-7 px-2.5 text-xs" onClick={onOpen} aria-label={`Open ${label}`}>Open</Button>
        <Button size="sm" variant="destructive" className="h-7 gap-1.5 px-2.5 text-xs" onClick={onStop} disabled={run.stopping} aria-label={`Stop ${label}`}>
          <Square className="h-3 w-3" /> Stop
        </Button>
      </div>
      <div className="absolute inset-x-0 bottom-0 h-0.5" aria-hidden="true">
        <div className="h-full bg-emerald-500 transition-[width] duration-300 motion-reduce:transition-none" style={{ width: `${progress}%` }} />
      </div>
    </div>
  )
}

/**
 * Shown on every screen while something is running, so traffic is never
 * invisible or out of reach. Several runs fold into a summary that expands to one
 * row each. Only names are announced to screen readers; the counters change
 * several times a second.
 */
export function RunBar({ runs, onOpen, onStop }: Props) {
  const [expanded, setExpanded] = useState(false)
  const several = runs.length > 1
  const errors = runs.reduce((sum, run) => sum + run.errors, 0)
  return (
    <>
      <div role="status" className="sr-only">{runs.map(describe).join('. ')}</div>
      {runs.length > 0 && (
        <section aria-label="Active runs" className="relative z-30 shrink-0 border-b border-emerald-500/30 bg-emerald-500/10 text-xs">
          {several && (
            <div className="flex h-10 items-center gap-3 px-4">
              {spinner}
              <span className="shrink-0 font-semibold">{runs.length} runs active</span>
              <span className="min-w-0 truncate text-muted-foreground">{runs.map((run) => run.projectName).join(', ')}</span>
              <span className={`shrink-0 font-mono tabular-nums ${errors > 0 ? 'text-red-600 dark:text-red-400' : 'text-muted-foreground'}`}>
                {errors.toLocaleString()} {errors === 1 ? 'error' : 'errors'}
              </span>
              <div className="ml-auto flex shrink-0 items-center gap-1.5">
                <Button size="sm" variant="outline" className="h-7 gap-1.5 px-2.5 text-xs" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
                  {expanded ? <ChevronUp className="h-3 w-3" /> : <ChevronDown className="h-3 w-3" />} {expanded ? 'Hide runs' : 'Show runs'}
                </Button>
                <Button
                  size="sm"
                  variant="destructive"
                  className="h-7 gap-1.5 px-2.5 text-xs"
                  disabled={runs.every((run) => run.stopping)}
                  onClick={() => runs.filter((run) => !run.stopping).forEach((run) => onStop(run))}
                >
                  <Square className="h-3 w-3" /> Stop all
                </Button>
              </div>
            </div>
          )}
          {(!several || expanded) && (
            <div className={several ? 'max-h-40 divide-y divide-emerald-500/20 overflow-y-auto border-t border-emerald-500/20' : undefined}>
              {runs.map((run) => (
                <RunRow key={run.projectId} run={run} onOpen={() => onOpen(run)} onStop={() => onStop(run)} />
              ))}
            </div>
          )}
        </section>
      )}
    </>
  )
}
