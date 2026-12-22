import { useEffect, useRef, useState } from 'react'
import { RunConfig, RunResponse } from '../types'
import type { RunStats } from '../components/LiveMonitor'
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

/** Everything about one run in progress. Dropped when the run ends. */
interface LiveRun {
  owner: RunOwner
  name: string
  startedAt: number
  /** Backend id of the current step; null between steps and before the first one starts. */
  runId: string | null
  stopped: boolean
  mode: string
  stats: RunStats
  // Queue (folder run or Run All)
  queued: boolean
  queue: RunQueueItem[]
  position: number
  total: number
  historyGroup: string | null
  /** Totals and output of the steps already done; polling adds the current step to these. */
  baseStats: RunStats
  baseLogs: string[]
  baseResponses: RunResponse[]
  // Connection and buffered events
  socket: WebSocket | null
  poll: ReturnType<typeof setInterval> | null
  flushTimer: ReturnType<typeof setTimeout> | null
  logs: string[]
  responses: RunResponse[]
  pendingStats: RunStats | null
}

type SessionChange = Partial<RunSession> | ((s: RunSession) => Partial<RunSession>)
type RunFinishedHandler = (projectId: string, outcome: RunOutcome) => void

interface RunnerDeps {
  lock: RunLock
  getOwner: () => RunOwner
  onSessions: (sessions: Record<string, RunSession>) => void
  onRuns: (runs: LiveRun[]) => void
  onFinished: RunFinishedHandler
}

/**
 * Drives the runs of every project. It lives outside React state so each run is
 * one plain object, and a late event can only reach the run it was sent for.
 */
function createRunner({ lock, getOwner, onSessions, onRuns, onFinished }: RunnerDeps) {
  const runs = new Map<string, LiveRun>()
  let sessions: Record<string, RunSession> = {}

  const isLive = (run: LiveRun) => runs.get(run.owner.projectId) === run
  const isCurrent = (run: LiveRun, runId: string) => isLive(run) && run.runId === runId
  const sessionOf = (projectId: string) => sessions[projectId] ?? EMPTY_SESSION

  const patchProject = (projectId: string, change: SessionChange) => {
    const session = sessionOf(projectId)
    sessions = { ...sessions, [projectId]: { ...session, ...(typeof change === 'function' ? change(session) : change) } }
    onSessions(sessions)
  }
  const patch = (run: LiveRun, change: SessionChange) => {
    if (isLive(run)) patchProject(run.owner.projectId, change)
  }

  /** Takes the run slot of the project on screen. */
  const acquire = (name: string): LiveRun | null => {
    const owner = { ...getOwner() }
    const blocking = lock.get(owner.projectId)
    if (blocking !== undefined) {
      toast.error(describeBlockingRun(blocking))
      return null
    }
    const run: LiveRun = {
      owner, name, startedAt: Date.now(),
      runId: null, stopped: false, mode: 'load', stats: EMPTY_STATS,
      queued: false, queue: [], position: 0, total: 0, historyGroup: null,
      baseStats: EMPTY_STATS, baseLogs: [], baseResponses: [],
      socket: null, poll: null, flushTimer: null, logs: [], responses: [], pendingStats: null,
    }
    lock.set(owner.projectId, name)
    runs.set(owner.projectId, run)
    onRuns([...runs.values()])
    return run
  }

  const release = (run: LiveRun, outcome: RunOutcome) => {
    if (!isLive(run)) return
    lock.delete(run.owner.projectId)
    runs.delete(run.owner.projectId)
    onRuns([...runs.values()])
    onFinished(run.owner.projectId, outcome)
  }

  const disconnect = (run: LiveRun) => {
    // Forget the socket before closing it, so its onclose is not taken for a dropped connection.
    const socket = run.socket
    run.socket = null
    if (socket) { try { socket.close() } catch {} }
    if (run.poll) { clearInterval(run.poll); run.poll = null }
    if (run.flushTimer) { clearTimeout(run.flushTimer); run.flushTimer = null }
  }

  const applyStats = (run: LiveRun, incoming: RunStats) => {
    const stats = run.queued ? mergeStats(run.baseStats, incoming) : incoming
    run.stats = stats
    patch(run, (s) => ({ stats, chartPoints: appendChartPoint(s.chartPoints, stats) }))
  }

  // Coalesce high-frequency stream events into batched, capped state updates.
  const flush = (run: LiveRun) => {
    if (run.flushTimer) { clearTimeout(run.flushTimer); run.flushTimer = null }
    if (run.pendingStats) {
      applyStats(run, run.pendingStats)
      run.pendingStats = null
    }
    if (run.logs.length) {
      const batch = run.logs
      run.logs = []
      patch(run, (s) => ({ logs: capTail(s.logs.concat(batch), LIVE_LOG_CAP) }))
    }
    if (run.responses.length) {
      const batch = run.responses
      run.responses = []
      patch(run, (s) => ({ responses: capTail(s.responses.concat(batch), LIVE_RESPONSE_CAP) }))
    }
  }
  const scheduleFlush = (run: LiveRun) => {
    if (!run.flushTimer) run.flushTimer = setTimeout(() => flush(run), FLUSH_INTERVAL_MS)
  }

  const startStep = async (
    run: LiveRun,
    testId: string,
    name: string,
    payload: Record<string, unknown>,
    fresh: boolean,
  ) => {
    disconnect(run)
    if (!isLive(run)) return
    run.runId = null
    const line = formatStartLine(name, payload, run.position, run.total)
    patch(run, (s) => ({
      runningTestId: testId,
      runningName: name,
      maxRequests: (payload.max_requests as number) ?? (payload.benchmark_requests as number) ?? (payload.probe_step_requests as number) ?? 0,
      status: 'running',
      ...(fresh
        ? { stats: EMPTY_STATS, responses: [], chartPoints: [], logs: [line] }
        : { logs: [...s.logs, '', `─── ${line}`] }),
    }))
    run.baseLogs = sessionOf(run.owner.projectId).logs
    run.baseResponses = sessionOf(run.owner.projectId).responses

    run.mode = String(payload.mode ?? 'load')
    track('run_started', { mode: run.mode })
    // Test data rides along with every run started from here (single, queued,
    // folder, Run All) without each caller having to remember it. The project and
    // environment pin queued steps to where the run started.
    const { projectId, environmentId, dataset } = run.owner
    const data = await api.startRun({
      ...payload,
      project_id: projectId,
      ...(environmentId ? { environment_id: environmentId } : {}),
      ...(dataset ? { dataset } : {}),
    })
    if (run.stopped || !isLive(run)) {
      // Stopped while the start request was in flight: the backend run must not outlive it.
      void api.stopRun(data.run_id).catch(() => {})
      return
    }
    run.runId = data.run_id
    if (data.history_id) patch(run, { lastHistoryId: data.history_id })
    void connect(run, data.run_id)
  }

  /** Ends a run after a failure to start one of its steps. */
  const abort = (run: LiveRun, e: any, fallback: string) => {
    if (!isLive(run)) return // already stopped, and possibly replaced by a newer run
    if (run.historyGroup) void api.finishHistoryGroup(run.historyGroup, 'failed').catch(() => {})
    disconnect(run)
    patch(run, { runQueue: null, status: 'idle' })
    release(run, 'failed')
    toast.error(e?.message || fallback)
  }

  const advanceQueue = (run: LiveRun) => {
    const next = run.queue.shift()!
    run.position += 1
    patch(run, { runQueue: { current: run.position, total: run.total } })
    const rawPayload = next.payload ?? buildLoadRunPayload(next.testId, next.cfg)
    const payload = run.historyGroup
      ? withHistoryStep(rawPayload, run.historyGroup, run.position - 1)
      : rawPayload
    startStep(run, next.testId, next.name, payload, false)
      .catch((e: any) => abort(run, e, 'Failed to start next endpoint'))
  }

  const finish = (run: LiveRun, runId: string) => {
    // The socket and the poller can both report the end; only the first one counts.
    if (!isCurrent(run, runId)) return
    run.runId = null
    flush(run) // drain any buffered logs/responses so the final ones show
    if (run.queued && !run.stopped) {
      run.baseStats = run.stats // already merged by applyStats
      if (run.queue.length > 0) {
        advanceQueue(run)
        return
      }
      patch(run, (s) => ({ runQueue: null, logs: [...s.logs, '', '─── Run All finished ───'] }))
    }
    patch(run, { status: run.stopped ? 'stopped' : 'finished' })
    track('run_finished', {
      mode: run.mode,
      status: run.stopped ? 'stopped' : run.stats.errors > 0 ? 'errors' : 'ok',
    })
    disconnect(run)
    // Native "run finished" notification (desktop-only, best-effort) so long
    // soak/benchmark runs surface their result when Beacon is backgrounded.
    // Skipped for user-stopped runs (they already know) and empty runs.
    if (!run.stopped && run.stats.attempts > 0) {
      void notifyRunFinished(run.stats, `${run.owner.projectName} / ${run.name}`)
    }
    release(run, run.stopped ? 'stopped' : run.stats.errors > 0 ? 'failed' : 'finished')
  }

  const startPolling = (run: LiveRun, runId: string) => {
    if (run.poll) return
    const socket = run.socket
    run.socket = null
    if (socket) { try { socket.close() } catch {} }
    run.poll = setInterval(async () => {
      try {
        const st: any = await api.getStatus(runId)
        if (!isCurrent(run, runId)) return
        if (st.stats) applyStats(run, st.stats)
        // Each poll returns the step's whole recent output, so it replaces the previous one.
        if (st.logs) {
          const incoming = st.logs.filter((l: string) => !l.includes('run_finished'))
          patch(run, { logs: capTail([...run.baseLogs, ...incoming], LIVE_LOG_CAP) })
        }
        if (st.responses) {
          patch(run, { responses: capTail([...run.baseResponses, ...st.responses], LIVE_RESPONSE_CAP) })
        }
        if (st.status && st.status !== 'running' && st.status !== 'stopping') finish(run, runId)
      } catch (e: any) {
        // A restarted backend has forgotten the run, so nothing is left to follow.
        if (/run not found/i.test(e?.message || '')) finish(run, runId)
      }
    }, 1000)
  }

  /** Follows a run over WebSocket, falling back to /status polling. */
  const connect = async (run: LiveRun, runId: string) => {
    const poll = () => { if (isCurrent(run, runId)) startPolling(run, runId) }
    let opened = false
    try {
      // Resolve the WS URL from the same base as REST (dynamic port in desktop).
      const url = await getWsUrl(runId)
      if (!isCurrent(run, runId)) return
      const ws = new WebSocket(url)
      run.socket = ws
      ws.onopen = async () => {
        opened = true
        // A very short run can end before the socket is up; its end event is then never seen.
        try {
          const st = await api.getStatus(runId)
          if (st.status !== 'running' && st.status !== 'stopping') poll()
        } catch {}
      }
      ws.onmessage = (ev) => {
        try {
          const msg = JSON.parse(ev.data)
          if (!isCurrent(run, runId) || (msg.run_id && msg.run_id !== runId)) return
          if (msg.type === 'log') {
            if (typeof msg.message === 'string' && msg.message.includes('run_finished')) finish(run, runId)
            else { run.logs.push(msg.message); scheduleFlush(run) }
          } else if (msg.type === 'stats') {
            // Keep only the latest snapshot; flush coalesces it into one render.
            run.pendingStats = msg.stats
            scheduleFlush(run)
          } else if (msg.type === 'response' && msg.response) {
            run.responses.push(msg.response)
            scheduleFlush(run)
          }
        } catch {}
      }
      ws.onerror = () => { if (!opened) poll() }
      // Still the current socket means the connection dropped mid-run: keep following by polling.
      ws.onclose = () => { if (run.socket === ws) poll() }
      setTimeout(() => { if (!opened) poll() }, 1500)
    } catch {
      poll()
    }
  }

  /**
   * Start a single run with a full payload (supports all 8 modes).
   * If `payload` is omitted, falls back to legacy cfg (load mode).
   */
  const start = async (testId: string, name: string, cfg: RunConfig, payload?: Record<string, unknown>) => {
    const run = acquire(name)
    if (!run) return
    const finalPayload = payload ?? buildLoadRunPayload(testId, cfg)
    patch(run, { runQueue: null, lastHistoryId: null, totalMaxRequests: (finalPayload.max_requests as number) ?? cfg.max_requests })
    try {
      await startStep(run, testId, name, finalPayload, true)
      if (!run.stopped) toast.success('Run started')
    } catch (e: any) {
      abort(run, e, 'Failed to start run')
    }
  }

  const startAll = async (items: RunQueueItem[], context?: RunGroupContext) => {
    if (items.length === 0) return
    const first = items[0]
    if (items.length === 1) {
      await start(first.testId, first.name, first.cfg, first.payload)
      return
    }
    const run = acquire(context?.targetName || 'Run All')
    if (!run) return
    run.queued = true
    run.queue = items.slice(1)
    run.position = 1
    run.total = items.length
    patch(run, {
      ...EMPTY_SESSION,
      status: 'running',
      runningTestId: first.testId,
      runningName: first.name,
      runQueue: { current: 1, total: items.length },
      totalMaxRequests: items.reduce((sum, item) => sum + item.cfg.max_requests, 0),
    })
    const rawPayload = first.payload ?? buildLoadRunPayload(first.testId, first.cfg)
    try {
      const group = await api.createHistoryGroup({
        source_type: context?.sourceType || 'run_all',
        target_id: context?.targetId,
        target_name: context?.targetName || 'Run all endpoints',
        mode: rawPayload.mode || 'load',
        endpoint_ids: items.map((item) => item.testId),
        project_id: run.owner.projectId,
        ...(run.owner.environmentId ? { environment_id: run.owner.environmentId } : {}),
      })
      if (!isLive(run)) {
        void api.finishHistoryGroup(group.history_id, 'stopped').catch(() => {})
        return
      }
      run.historyGroup = group.history_id
      patch(run, { lastHistoryId: group.history_id })
    } catch {
      // History is auxiliary: a database/API failure must not block the run.
    }

    if (!isLive(run)) return
    try {
      const payload = run.historyGroup ? withHistoryStep(rawPayload, run.historyGroup, 0) : rawPayload
      await startStep(run, first.testId, first.name, payload, true)
      if (!run.stopped) toast.success(`Run All started (${items.length} endpoints)`)
    } catch (e: any) {
      abort(run, e, 'Failed to start run')
    }
  }

  /** Stops the run of one project. Runs in other projects continue. */
  const stop = async (projectId: string) => {
    const run = runs.get(projectId)
    if (!run) return
    run.stopped = true
    run.queue = []
    patch(run, { runQueue: null, status: 'stopped' })
    if (run.historyGroup) {
      void api.finishHistoryGroup(run.historyGroup, 'stopped').catch(() => {})
      run.historyGroup = null
    }
    toast.info(`Stopping run in ${run.owner.projectName}…`)
    const runId = run.runId
    if (!runId) {
      // No backend run to wait for yet; startStep stops it if one still appears.
      disconnect(run)
      release(run, 'stopped')
      return
    }
    try {
      await api.stopRun(runId)
    } catch {
      // The slot stays taken and the state goes back to running: traffic may still be flowing.
      if (!isCurrent(run, runId)) return
      run.stopped = false
      patch(run, { status: 'running' })
      toast.error('Could not stop the run. Try again.')
    }
  }

  /** Clears the results of the project on screen. A run in progress is never cleared. */
  const clear = () => {
    const { projectId } = getOwner()
    if (!runs.has(projectId)) patchProject(projectId, EMPTY_SESSION)
  }

  const disconnectAll = () => runs.forEach(disconnect)

  return { start, startAll, stop, clear, disconnectAll }
}

/**
 * Endpoint runs: single or queued "run all", streaming logs/stats/responses.
 *
 * Results are kept per project. `owner` is the project on screen and decides which
 * session is returned and where a new run starts; runs in flight keep writing to the
 * project they started in. `lock` is shared with scenarios, so a project never has
 * more than one run while other projects can run in parallel.
 */
export function useRun(owner: RunOwner, lock: RunLock, onFinished?: RunFinishedHandler) {
  const [sessions, setSessions] = useState<Record<string, RunSession>>({})
  const [runs, setRuns] = useState<LiveRun[]>([])
  const ownerRef = useRef(owner)
  ownerRef.current = owner
  const onFinishedRef = useRef(onFinished)
  onFinishedRef.current = onFinished
  const [runner] = useState(() => createRunner({
    lock,
    getOwner: () => ownerRef.current,
    onSessions: setSessions,
    onRuns: setRuns,
    onFinished: (projectId, outcome) => onFinishedRef.current?.(projectId, outcome),
  }))
  useEffect(() => () => runner.disconnectAll(), [runner])

  const activeRuns = runs.map((run): ActiveRun => {
    const session = sessions[run.owner.projectId] ?? EMPTY_SESSION
    return {
      kind: 'load',
      startedAt: run.startedAt,
      projectId: run.owner.projectId,
      projectName: run.owner.projectName,
      name: session.runningName || run.name,
      done: session.stats.attempts,
      total: session.runQueue ? session.totalMaxRequests : session.maxRequests,
      errors: session.stats.errors,
      stopping: session.status === 'stopped',
    }
  })

  return {
    ...(sessions[owner.projectId] ?? EMPTY_SESSION),
    activeRuns,
    start: runner.start,
    startAll: runner.startAll,
    stop: runner.stop,
    clear: runner.clear,
  }
}
