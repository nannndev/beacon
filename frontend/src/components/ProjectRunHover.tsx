import { useEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { Square } from 'lucide-react'
import { cn } from '@/lib/utils'
import { Button } from './ui/button'
import type { ActiveRun } from '../lib/runSession'

interface Props {
  /** The run in progress in this project, if any. Without one, only the children render. */
  run?: ActiveRun
  onOpen: (run: ActiveRun) => void
  onStop: (run: ActiveRun) => void
  children: ReactNode
}

const CARD_HEIGHT = 170
// Long enough to move the pointer from the project row into the card.
const CLOSE_DELAY_MS = 160

/** Shows a project's run in progress in a card beside its sidebar row, on hover or focus. */
export function ProjectRunHover({ run, onOpen, onStop, children }: Props) {
  const rowRef = useRef<HTMLDivElement>(null)
  const closeTimer = useRef<ReturnType<typeof setTimeout>>()
  const [position, setPosition] = useState<{ left: number; top: number } | null>(null)

  const cancelClose = () => clearTimeout(closeTimer.current)
  const show = () => {
    cancelClose()
    const rect = rowRef.current?.getBoundingClientRect()
    if (rect) setPosition({ left: rect.right + 8, top: Math.max(8, Math.min(rect.top, window.innerHeight - CARD_HEIGHT)) })
  }
  const hide = () => { cancelClose(); setPosition(null) }
  const hideSoon = () => {
    cancelClose()
    closeTimer.current = setTimeout(() => setPosition(null), CLOSE_DELAY_MS)
  }
  useEffect(() => cancelClose, [])

  const percent = run && run.total > 0 ? Math.min(100, Math.round((run.done / run.total) * 100)) : null

  return (
    <div
      ref={rowRef}
      onMouseEnter={show}
      onMouseLeave={hideSoon}
      onFocus={show}
      onBlur={hideSoon}
      onKeyDown={(event) => { if (event.key === 'Escape') hide() }}
    >
      {children}
      {/* In a portal, so the scrolling project list cannot clip it. */}
      {run && position && createPortal(
        <div
          role="group"
          aria-label={`Run in ${run.projectName}`}
          style={position}
          className="fixed z-50 w-64 rounded-lg border border-border bg-popover p-3 text-xs text-popover-foreground shadow-lg"
        >
          <div className="flex items-baseline justify-between gap-2">
            <span className="min-w-0 truncate text-sm font-semibold">{run.name}</span>
            <span className={cn('shrink-0', run.stopping ? 'text-amber-600 dark:text-amber-400' : 'text-emerald-600 dark:text-emerald-400')}>
              {run.stopping ? 'Stopping' : 'Running'}
            </span>
          </div>
          <div className="mt-2.5 h-1 overflow-hidden rounded-full bg-muted" aria-hidden="true">
            <div className="h-full rounded-full bg-emerald-500 transition-[width] duration-300 motion-reduce:transition-none" style={{ width: `${percent ?? 0}%` }} />
          </div>
          <div className="mt-1.5 flex justify-between font-mono tabular-nums text-muted-foreground">
            <span>{run.done.toLocaleString()}{run.total > 0 && ` / ${run.total.toLocaleString()}`}</span>
            <span className={run.errors > 0 ? 'text-red-600 dark:text-red-400' : undefined}>
              {run.errors.toLocaleString()} {run.errors === 1 ? 'error' : 'errors'}
            </span>
          </div>
          <div className="mt-3 flex gap-2">
            <Button size="sm" variant="outline" className="h-7 flex-1 text-xs" onClick={() => { hide(); onOpen(run) }}>View results</Button>
            <Button size="sm" variant="destructive" className="h-7 flex-1 gap-1.5 text-xs" onClick={() => onStop(run)} disabled={run.stopping}>
              <Square className="h-3 w-3" /> Stop
            </Button>
          </div>
        </div>,
        document.body,
      )}
    </div>
  )
}
