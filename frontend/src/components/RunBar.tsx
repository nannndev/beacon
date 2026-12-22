import { Loader2, Square } from 'lucide-react'
import { Button } from './ui/button'
import type { ActiveRun } from '../lib/runSession'

interface Props {
  run: ActiveRun | null
  onOpen: () => void
  onStop: () => void
}

/**
 * Shown on every screen while something is running, so traffic is never
 * invisible or out of reach. Only the name is announced to screen readers; the
 * counters change several times a second.
 */
export function RunBar({ run, onOpen, onStop }: Props) {
  const progress = run && run.total > 0 ? Math.min(100, (run.done / run.total) * 100) : 0
  return (
    <>
      <div role="status" className="sr-only">
        {run ? `${run.name} is ${run.stopping ? 'stopping' : 'running'} in ${run.projectName}` : ''}
      </div>
      {run && (
        <section aria-label="Active run" className="relative z-30 flex h-10 shrink-0 items-center gap-3 border-b border-emerald-500/30 bg-emerald-500/10 px-4 text-xs">
          <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-emerald-600 motion-reduce:animate-none dark:text-emerald-400" aria-hidden="true" />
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
            <Button size="sm" variant="outline" className="h-7 px-2.5 text-xs" onClick={onOpen}>Open</Button>
            <Button size="sm" variant="destructive" className="h-7 gap-1.5 px-2.5 text-xs" onClick={onStop} disabled={run.stopping}>
              <Square className="h-3 w-3" /> Stop
            </Button>
          </div>
          <div className="absolute inset-x-0 bottom-0 h-0.5" aria-hidden="true">
            <div className="h-full bg-emerald-500 transition-[width] duration-300 motion-reduce:transition-none" style={{ width: `${progress}%` }} />
          </div>
        </section>
      )}
    </>
  )
}
