import { useEffect, useRef, useState, useCallback } from 'react'
import { RunConfig, RunResponse } from '../types'
import { RunStats } from '../components/LiveMonitor'
import { api, getWsUrl } from '../lib/api'
import {
  appendChartPoint, describeBlockingRun, mergeStats, EMPTY_SESSION, EMPTY_STATS,
  type ActiveRun, type RunLock, type RunOutcome, type RunOwner, type RunSession,
} from '../lib/runSession'
import { toast } from '../components/ui/toast'
import { buildLoadRunPayload } from './runPayload'
import { withHistoryStep } from './useAppView'
import { notifyRunFinished } from '../lib/notify'
import { track } from '../lib/analytics'

// Live-view caps + flush cadence. At high RPS the backend emits a log + a
// response event per request; appending each to state one-by-one caused a
// re-render storm and unbounded DOM growth (the freeze/jank users saw). We
// instead buffer incoming events and flush them in one batched update a few
// times per second, and keep only the most recent N in the live view. Full
// data is always preserved in Run History / export — these caps are display-only.
const LIVE_LOG_CAP = 1000
const LIVE_RESPONSE_CAP = 500
const FLUSH_INTERVAL_MS = 120

function capTail<T>(arr: T[], cap: number): T[] {
  return arr.length > cap ? arr.slice(arr.length - cap) : arr
}

export interface RunQueueItem {
  testId: string
  name: string
  cfg: RunConfig
  /** Optional full payload override (for mode-based runs). When set, cfg is ignored. */
  payload?: Record<string, unknown>
}

export interface RunGroupContext {
  sourceType: 'run_all' | 'folder'
  targetId?: string
  targetName: string
}

function formatStartLine(name: string, payload: Record<string, unknown>, queuePos?: number, queueTotal?: number): string {
  const prefix = queuePos && queueTotal ? `[${queuePos}/${queueTotal}] ` : ''
  const mode = (payload.mode as string) ?? 'load'
  const cfg = payload as any
  const detail = mode === 'load'
    ? `${cfg.concurrency ?? 1} workers × ${cfg.max_requests ?? '?'} req · ${cfg.no_delay ? 'no delay' : `${Math.round((cfg.delay_ms ?? 0))}ms`}`
    : mode
  return `${prefix}Starting "${name}" [${mode}] — ${detail}`
}

/**
 * Drives endpoint runs: single or queued "run all", streaming logs/stats/responses
 * over WebSocket with /status polling fallback.
 *
 * Results are kept per project. `owner` is the project on screen and decides which
 * session is returned; a run in flight keeps writing to the project it started in.
 * `lock` is shared with scenarios so only one run is ever active.
 */
export function useRun(owner: RunOwner, lock: RunLock, onFinished?: (projectId: string, outcome: RunOutcome) => void) {
  const [sessions, setSessions] = useState<Record<string, RunSession>>({})
  const ownerRef = useRef(owner)
  ownerRef.current = owner
  const onFinishedRef = useRef(onFinished)
  onFinishedRef.current = onFinished

  // Everything below describes the active run, not the project on screen.
  const activeRef = useRef<RunOwner | null>(null)
  const [activeProjectId, setActiveProjectId] = useState<string | null>(null)
  const wsRef = useRef<WebSocket | null>(null)
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const runIdRef = useRef<string | null>(null)
  const statsRef = useRef<RunStats>(EMPTY_STATS)
  const runAllModeRef = useRef(false)
  const stoppedRef = useRef(false)
  const queueRef = useRef<RunQueueItem[]>([])
  const queuePosRef = useRef({ current: 0, total: 0 })
  const historyGroupRef = useRef<string | null>(null)
  const analyticsModeRef = useRef('load')
  const baseStatsRef = useRef<RunStats>(EMPTY_STATS)

  const patchProject = useCallback((projectId: string, change: Partial<RunSession> | ((s: RunSession) => Partial<RunSession>)) => {
    setSessions((prev) => {
      const session = prev[projectId] ?? EMPTY_SESSION
      return { ...prev, [projectId]: { ...session, ...(typeof change === 'function' ? change(session) : change) } }
    })
  }, [])
  const patch = useCallback((change: Parameters<typeof patchProject>[1]) => {
    if (activeRef.current) patchProject(activeRef.current.projectId, change)
  }, [patchProject])

  /** Takes the app-wide run slot for the project on screen. */
  const acquire = useCallback((name: string): boolean => {
    if (lock.current) {
      toast.error(describeBlockingRun(lock.current))
      return false
    }
    const run = { ...ownerRef.current }
    lock.current = { projectId: run.projectId, projectName: run.projectName, name }
    activeRef.current = run
    setActiveProjectId(run.projectId)
    stoppedRef.current = false
    runIdRef.current = null
    return true
  }, [lock])

  const release = useCallback((outcome: RunOutcome) => {
    const projectId = activeRef.current?.projectId
    if (!projectId) return
    lock.current = null
    activeRef.current = null
    setActiveProjectId(null)
    onFinishedRef.current?.(projectId, outcome)
  }, [lock])

  // Coalesce high-frequency stream events into batched, capped state updates.
  const logBufRef = useRef<string[]>([])
  const respBufRef = useRef<RunResponse[]>([])
  const pendingStatsRef = useRef<RunStats | null>(null)
  const flushTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const applyStatsRef = useRef<(s: RunStats) => void>(() => {})

  const flushBuffers = useCallback(() => {
    if (flushTimerRef.current) { clearTimeout(flushTimerRef.current); flushTimerRef.current = null }
    if (pendingStatsRef.current) {
      applyStatsRef.current(pendingStatsRef.current)
      pendingStatsRef.current = null
    }
    if (logBufRef.current.length) {
      const batch = logBufRef.current
      logBufRef.current = []
      patch((s) => ({ logs: capTail(s.logs.concat(batch), LIVE_LOG_CAP) }))
    }
    if (respBufRef.current.length) {
      const batch = respBufRef.current
      respBufRef.current = []
      patch((s) => ({ responses: capTail(s.responses.concat(batch), LIVE_RESPONSE_CAP) }))
    }
  }, [patch])

  const scheduleFlush = useCallback(() => {
    if (flushTimerRef.current) return
    flushTimerRef.current = setTimeout(() => { flushTimerRef.current = null; flushBuffers() }, FLUSH_INTERVAL_MS)
  }, [flushBuffers])

  const cleanupSockets = useCallback(() => {
    // Forget the socket before closing it, so its onclose is not taken for a dropped connection.
    const ws = wsRef.current
    wsRef.current = null
    if (ws) { try { ws.close() } catch {} }
    if (pollRef.current) { clearInterval(pollRef.current); pollRef.current = null }
    if (flushTimerRef.current) { clearTimeout(flushTimerRef.current); flushTimerRef.current = null }
  }, [])

  useEffect(() => cleanupSockets, [cleanupSockets])

  const applyStats = useCallback((incoming: RunStats) => {
    const stats = runAllModeRef.current ? mergeStats(baseStatsRef.current, incoming) : incoming
    statsRef.current = stats
    patch((s) => ({ stats, chartPoints: appendChartPoint(s.chartPoints, stats) }))
  }, [patch])
  useEffect(() => { applyStatsRef.current = applyStats }, [applyStats])

  const startInternal = useCallback(async (
    testId: string,
    name: string,
    payload: Record<string, unknown>,
    opts: { fresh: boolean; queuePos?: number; queueTotal?: number },
  ) => {
    cleanupSockets()
    const run = activeRef.current
    if (!run) return
    runIdRef.current = null
    const line = formatStartLine(name, payload, opts.queuePos, opts.queueTotal)
    if (opts.fresh) {
      baseStatsRef.current = EMPTY_STATS
      statsRef.current = EMPTY_STATS
      logBufRef.current = []
      respBufRef.current = []
      pendingStatsRef.current = null
    }
    patch((s) => ({
      runningTestId: testId,
      runningName: name,
      maxRequests: (payload.max_requests as number) ?? (payload.benchmark_requests as number) ?? (payload.probe_step_requests as number) ?? 0,
      status: 'running',
      ...(opts.fresh
        ? { stats: EMPTY_STATS, responses: [], chartPoints: [], logs: [line] }
        : { logs: [...s.logs, '', `─── ${line}`] }),
    }))

    analyticsModeRef.current = String(payload.mode ?? 'load')
    track('run_started', { mode: analyticsModeRef.current })
    // Test data rides along with every run started from here (single, queued,
    // folder, Run All) without each caller having to remember it. The project and
    // environment pin queued steps to where the run started.
    const data = await api.startRun({
      ...payload,
      project_id: run.projectId,
      ...(run.environmentId ? { environment_id: run.environmentId } : {}),
      ...(run.dataset ? { dataset: run.dataset } : {}),
    })
    if (stoppedRef.current || activeRef.current !== run) {
      // Stopped while the start request was in flight: the backend run must not outlive it.
      void api.stopRun(data.run_id).catch(() => {})
      return
    }
    runIdRef.current = data.run_id
    if (data.history_id) patch({ lastHistoryId: data.history_id })
    connectRef.current(data.run_id)
  }, [cleanupSockets, patch])

  /** Ends the active run after a failure to start one of its steps. */
  const abort = useCallback((run: RunOwner, e: any, fallback: string) => {
    if (activeRef.current !== run) return // already stopped, and possibly replaced by a newer run
    if (historyGroupRef.current) {
      void api.finishHistoryGroup(historyGroupRef.current, 'failed').catch(() => {})
      historyGroupRef.current = null
    }
    runAllModeRef.current = false
    queueRef.current = []
    cleanupSockets()
    patch({ runQueue: null, status: 'idle' })
    release('failed')
    toast.error(e?.message || fallback)
  }, [cleanupSockets, patch, release])

  const advanceQueue = useCallback(() => {
    const run = activeRef.current
    if (!run || queueRef.current.length === 0) return
    const next = queueRef.current.shift()!
    const pos = queuePosRef.current.current + 1
    const total = queuePosRef.current.total
    queuePosRef.current = { current: pos, total }
    patch({ runQueue: { current: pos, total } })
    const rawPayload = next.payload ?? buildLoadRunPayload(next.testId, next.cfg)
    const payload = historyGroupRef.current
      ? withHistoryStep(rawPayload, historyGroupRef.current, pos - 1)
      : rawPayload
    startInternal(next.testId, next.name, payload, { fresh: false, queuePos: pos, queueTotal: total })
      .catch((e: any) => abort(run, e, 'Failed to start next endpoint'))
  }, [abort, patch, startInternal])

  const finish = useCallback((rid: string) => {
    // The socket and the poller can both report the end; only the first one counts.
    if (rid !== runIdRef.current) return
    runIdRef.current = null
    flushBuffers() // drain any buffered logs/responses so the final ones show
    const finalStats = statsRef.current
    if (runAllModeRef.current && !stoppedRef.current) {
      baseStatsRef.current = statsRef.current // already merged by applyStats
      if (queueRef.current.length > 0) {
        advanceQueue()
        return
      }
      runAllModeRef.current = false
      historyGroupRef.current = null
      patch((s) => ({ runQueue: null, logs: [...s.logs, '', '─── Run All finished ───'] }))
    }
    patch({ status: stoppedRef.current ? 'stopped' : 'finished' })
    track('run_finished', {
      mode: analyticsModeRef.current,
      status: stoppedRef.current ? 'stopped' : finalStats.errors > 0 ? 'errors' : 'ok',
    })
    cleanupSockets()
    // Native "run finished" notification (desktop-only, best-effort) so long
    // soak/benchmark runs surface their result when Beacon is backgrounded.
    // Skipped for user-stopped runs (they already know) and empty runs.
    if (!stoppedRef.current && finalStats.attempts > 0) {
      void notifyRunFinished(finalStats)
    }
    release(stoppedRef.current ? 'stopped' : finalStats.errors > 0 ? 'failed' : 'finished')
  }, [advanceQueue, cleanupSockets, flushBuffers, patch, release])

  const finishRef = useRef(finish)
  useEffect(() => { finishRef.current = finish }, [finish])

  const startPolling = useCallback((rid: string) => {
    if (pollRef.current) return
    const ws = wsRef.current
    wsRef.current = null
    if (ws) { try { ws.close() } catch {} }
    pollRef.current = setInterval(async () => {
      try {
        const st: any = await api.getStatus(rid)
        if (rid !== runIdRef.current) return
        const queued = runAllModeRef.current
        if (st.stats) applyStats(st.stats)
        if (st.logs) {
          patch((s) => {
            const incoming = st.logs.filter((l: string) => !l.includes('run_finished'))
            if (queued) return { logs: [...s.logs, ...incoming.slice(Math.max(0, incoming.length - 5))] }
            return { logs: incoming }
          })
        }
        if (st.responses) {
          patch((s) => ({ responses: capTail(queued ? [...s.responses, ...st.responses] : st.responses, LIVE_RESPONSE_CAP) }))
        }
        if (st.status && st.status !== 'running' && st.status !== 'stopping') finishRef.current(rid)
      } catch (e: any) {
        // A restarted backend has forgotten the run, so nothing is left to follow.
        if (/run not found/i.test(e?.message || '')) finishRef.current(rid)
      }
    }, 1000)
  }, [applyStats, patch])

  const connect = useCallback((rid: string) => {
    let opened = false
    // Resolve the WS URL from the same base as REST (dynamic port in desktop);
    // fire-and-forget so callers stay synchronous. Falls back to /status polling.
    ;(async () => {
      try {
        const url = await getWsUrl()
        if (rid !== runIdRef.current) return
        const ws = new WebSocket(url)
        wsRef.current = ws
        ws.onopen = async () => {
          opened = true
          // A very short run can end before the socket is up; its end event is then never seen.
          try {
            const st = await api.getStatus(rid)
            if (rid === runIdRef.current && st.status !== 'running' && st.status !== 'stopping') startPolling(rid)
          } catch {}
        }
        ws.onmessage = (ev) => {
          try {
            const msg = JSON.parse(ev.data)
            if (rid !== runIdRef.current || (msg.run_id && msg.run_id !== rid)) return
            if (msg.type === 'log') {
              if (typeof msg.message === 'string' && msg.message.includes('run_finished')) finishRef.current(rid)
              else { logBufRef.current.push(msg.message); scheduleFlush() }
            } else if (msg.type === 'stats') {
              // Keep only the latest snapshot; flush coalesces it into one render.
              pendingStatsRef.current = msg.stats
              scheduleFlush()
            } else if (msg.type === 'response' && msg.response) {
              respBufRef.current.push(msg.response)
              scheduleFlush()
            }
          } catch {}
        }
        ws.onerror = () => { if (!opened && rid === runIdRef.current) startPolling(rid) }
        // Still the current socket means the connection dropped mid-run: keep following by polling.
        ws.onclose = () => { if (wsRef.current === ws && rid === runIdRef.current) startPolling(rid) }
        setTimeout(() => { if (!opened && rid === runIdRef.current) startPolling(rid) }, 1500)
      } catch {
        startPolling(rid)
      }
    })()
  }, [scheduleFlush, startPolling])

  const connectRef = useRef(connect)
  useEffect(() => { connectRef.current = connect }, [connect])

  /**
   * Start a single run with a full payload (supports all 8 modes).
   * If `payload` is omitted, falls back to legacy cfg (load mode).
   */
  const start = useCallback(async (
    testId: string,
    name: string,
    cfg: RunConfig,
    payload?: Record<string, unknown>,
  ) => {
    if (!acquire(name)) return
    const run = activeRef.current!
    runAllModeRef.current = false
    historyGroupRef.current = null
    queueRef.current = []
    const finalPayload = payload ?? buildLoadRunPayload(testId, cfg)
    patch({ runQueue: null, lastHistoryId: null, totalMaxRequests: (finalPayload.max_requests as number) ?? cfg.max_requests })
    try {
      await startInternal(testId, name, finalPayload, { fresh: true })
      if (!stoppedRef.current) toast.success('Run started')
    } catch (e: any) {
      abort(run, e, 'Failed to start run')
    }
  }, [abort, acquire, patch, startInternal])

  const startAll = useCallback(async (items: RunQueueItem[], context?: RunGroupContext) => {
    if (items.length === 0) return
    if (items.length === 1) {
      await start(items[0].testId, items[0].name, items[0].cfg, items[0].payload)
      return
    }
    if (!acquire(context?.targetName || 'Run All')) return
    const run = activeRef.current!
    runAllModeRef.current = true
    queueRef.current = items.slice(1)
    queuePosRef.current = { current: 1, total: items.length }
    historyGroupRef.current = null
    patch({
      ...EMPTY_SESSION,
      status: 'running',
      runningTestId: items[0].testId,
      runningName: items[0].name,
      runQueue: { current: 1, total: items.length },
      totalMaxRequests: items.reduce((sum, item) => sum + item.cfg.max_requests, 0),
    })
    try {
      const firstPayload = items[0].payload ?? buildLoadRunPayload(items[0].testId, items[0].cfg)
      const group = await api.createHistoryGroup({
        source_type: context?.sourceType || 'run_all',
        target_id: context?.targetId,
        target_name: context?.targetName || 'Run all endpoints',
        mode: firstPayload.mode || 'load',
        endpoint_ids: items.map((item) => item.testId),
        project_id: run.projectId,
        ...(run.environmentId ? { environment_id: run.environmentId } : {}),
      })
      if (stoppedRef.current || activeRef.current !== run) {
        void api.finishHistoryGroup(group.history_id, 'stopped').catch(() => {})
        return
      }
      historyGroupRef.current = group.history_id
      patch({ lastHistoryId: group.history_id })
    } catch {
      // History is auxiliary: a database/API failure must not block the run.
    }

    if (stoppedRef.current || activeRef.current !== run) return
    try {
      const first = items[0]
      const rawPayload = first.payload ?? buildLoadRunPayload(first.testId, first.cfg)
      const payload = historyGroupRef.current
        ? withHistoryStep(rawPayload, historyGroupRef.current, 0)
        : rawPayload
      await startInternal(first.testId, first.name, payload, {
        fresh: true,
        queuePos: 1,
        queueTotal: items.length,
      })
      if (!stoppedRef.current) toast.success(`Run All started (${items.length} endpoints)`)
    } catch (e: any) {
      abort(run, e, 'Failed to start run')
    }
  }, [abort, acquire, patch, start, startInternal])

  /** Stops the active run, whichever project is on screen. */
  const stop = useCallback(async () => {
    if (!activeRef.current) return
    stoppedRef.current = true
    queueRef.current = []
    runAllModeRef.current = false
    patch({ runQueue: null, status: 'stopped' })
    if (historyGroupRef.current) {
      void api.finishHistoryGroup(historyGroupRef.current, 'stopped').catch(() => {})
      historyGroupRef.current = null
    }
    toast.info('Stopping run…')
    const rid = runIdRef.current
    if (!rid) {
      // No backend run to wait for yet; startInternal stops it if one still appears.
      cleanupSockets()
      release('stopped')
      return
    }
    try {
      await api.stopRun(rid)
    } catch {
      // The slot stays taken and the state goes back to running: traffic may still be flowing.
      if (rid !== runIdRef.current) return
      stoppedRef.current = false
      patch({ status: 'running' })
      toast.error('Could not stop the run. Try again.')
    }
  }, [cleanupSockets, patch, release])

  /** Clears the results of the project on screen. A run in progress is never cleared. */
  const clear = useCallback(() => {
    const projectId = ownerRef.current.projectId
    if (activeRef.current?.projectId === projectId) return
    patchProject(projectId, EMPTY_SESSION)
  }, [patchProject])

  const session = sessions[owner.projectId] ?? EMPTY_SESSION
  const activeSession = activeProjectId ? sessions[activeProjectId] : undefined
  const activeRun: ActiveRun | null = activeProjectId && activeSession
    ? {
        projectId: activeProjectId,
        projectName: activeRef.current?.projectName ?? '',
        name: activeSession.runningName,
        done: activeSession.stats.attempts,
        total: activeSession.runQueue ? activeSession.totalMaxRequests : activeSession.maxRequests,
        errors: activeSession.stats.errors,
        stopping: activeSession.status === 'stopped',
      }
    : null

  return {
    ...session,
    activeRun,
    start,
    startAll,
    stop,
    clear,
  }
}
