import { useRef, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react'
import { ChevronDown, ChevronUp, Loader2 } from 'lucide-react'
import { cn } from '@/lib/utils'
import { usePersistentState } from '../hooks/usePersistentState'

export type ResultsTab = 'monitor' | 'scenario' | 'response'

export interface ResultsTabItem {
  id: ResultsTab
  label: string
  busy?: boolean
  content: ReactNode
}

interface Props {
  tabs: ResultsTabItem[]
  active: ResultsTab
  onActiveChange: (tab: ResultsTab) => void
  open: boolean
  onOpenChange: (open: boolean) => void
}

const DEFAULT_HEIGHT = 420
const MIN_HEIGHT = 180
/** Height always left above the panel for the header, run controls and endpoints. */
const RESERVED_ABOVE = 300
const KEY_STEP = 32

function clampHeight(height: number, available: number): number {
  const max = Math.max(MIN_HEIGHT, available - RESERVED_ABOVE)
  return Math.min(max, Math.max(MIN_HEIGHT, Math.round(height)))
}

/**
 * Results docked under the endpoint list, so a run is visible without scrolling.
 * Hidden tabs stay mounted and keep their selection and filters.
 */
export function ResultsPanel({ tabs, active, onActiveChange, open, onOpenChange }: Props) {
  const [height, setHeight] = usePersistentState('beacon.ui.resultsHeight', DEFAULT_HEIGHT)
  const panelRef = useRef<HTMLElement>(null)
  const available = () => panelRef.current?.parentElement?.clientHeight || window.innerHeight
  const resize = (next: number) => setHeight(clampHeight(next, available()))

  const startResize = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return
    event.preventDefault()
    const handle = event.currentTarget
    const startY = event.clientY
    // Start from what is on screen, which CSS may have capped below the saved height.
    const startHeight = panelRef.current?.offsetHeight ?? height
    handle.setPointerCapture(event.pointerId)
    const move = (e: globalThis.PointerEvent) => resize(startHeight + startY - e.clientY)
    const end = () => {
      handle.removeEventListener('pointermove', move)
      handle.removeEventListener('pointerup', end)
      handle.removeEventListener('pointercancel', end)
    }
    handle.addEventListener('pointermove', move)
    handle.addEventListener('pointerup', end)
    handle.addEventListener('pointercancel', end)
  }

  const onHandleKey = (event: KeyboardEvent) => {
    const current = panelRef.current?.offsetHeight || height
    const next = event.key === 'ArrowUp' ? current + KEY_STEP
      : event.key === 'ArrowDown' ? current - KEY_STEP
        : event.key === 'Home' ? MIN_HEIGHT
          : event.key === 'End' ? available()
            : null
    if (next === null) return
    event.preventDefault()
    resize(next)
  }

  const onTabKey = (event: KeyboardEvent, index: number) => {
    const step = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0
    if (!step) return
    event.preventDefault()
    const next = tabs[(index + step + tabs.length) % tabs.length]
    onActiveChange(next.id)
    document.getElementById(`results-tab-${next.id}`)?.focus()
  }

  return (
    <section
      ref={panelRef}
      aria-label="Results"
      className="relative flex shrink-0 flex-col border-t border-border bg-card"
      style={open ? { height, maxHeight: `max(${MIN_HEIGHT}px, calc(100% - ${RESERVED_ABOVE}px))`, minHeight: MIN_HEIGHT } : undefined}
    >
      {open && (
        <div
          role="separator"
          aria-orientation="horizontal"
          aria-label="Resize results panel"
          aria-valuenow={height}
          aria-valuemin={MIN_HEIGHT}
          tabIndex={0}
          onPointerDown={startResize}
          onKeyDown={onHandleKey}
          onDoubleClick={() => resize(DEFAULT_HEIGHT)}
          title="Drag to resize. Double-click to reset."
          className="absolute inset-x-0 -top-1 z-10 h-2 cursor-row-resize touch-none hover:bg-primary/30 focus-visible:bg-primary/50 focus-visible:outline-none"
        />
      )}
      <div className={cn('flex h-10 shrink-0 items-center gap-1 px-3', open && 'border-b border-border')}>
        <div role="tablist" aria-label="Results" className="flex items-center gap-1">
          {tabs.map((tab, index) => (
            <button
              key={tab.id}
              id={`results-tab-${tab.id}`}
              type="button"
              role="tab"
              aria-selected={tab.id === active}
              aria-controls={`results-panel-${tab.id}`}
              tabIndex={tab.id === active ? 0 : -1}
              onKeyDown={(event) => onTabKey(event, index)}
              onClick={() => { onActiveChange(tab.id); onOpenChange(true) }}
              className={cn(
                'inline-flex h-7 items-center gap-1.5 rounded-md px-2.5 text-xs font-medium transition-colors',
                tab.id === active && open ? 'bg-muted text-foreground' : 'text-muted-foreground hover:bg-muted/60 hover:text-foreground',
              )}
            >
              {tab.busy && <Loader2 className="h-3 w-3 animate-spin text-emerald-500 motion-reduce:animate-none" aria-label="In progress" />}
              {tab.label}
            </button>
          ))}
        </div>
        <button
          type="button"
          onClick={() => onOpenChange(!open)}
          aria-expanded={open}
          aria-label={open ? 'Collapse results' : 'Expand results'}
          title={open ? 'Collapse results' : 'Expand results'}
          className="ml-auto grid h-7 w-7 place-items-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground"
        >
          {open ? <ChevronDown className="h-4 w-4" /> : <ChevronUp className="h-4 w-4" />}
        </button>
      </div>
      {tabs.map((tab) => (
        <div
          key={tab.id}
          id={`results-panel-${tab.id}`}
          role="tabpanel"
          aria-labelledby={`results-tab-${tab.id}`}
          hidden={!open || tab.id !== active}
          className={cn('min-h-0 flex-1 overflow-auto', tab.id !== 'monitor' && 'p-3')}
        >
          {tab.content}
        </div>
      ))}
    </section>
  )
}
