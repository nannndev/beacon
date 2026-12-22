import { appendBounded, deriveInstantRps, type ChartPoint, type StatsSnapshot } from '../components/liveMonitorMetrics'
import type { RunStats, RunStatus } from '../components/LiveMonitor'
import type { RunResponse } from '../types'
import type { DatasetSpec } from './api'

/** The project a run belongs to, captured when it starts and kept until it ends. */
export interface RunOwner {
  projectId: string
  projectName: string
  environmentId?: string
  dataset?: DatasetSpec | null
}

/**
 * Names of the runs in progress, keyed by project and shared by load runs and
 * scenarios. Each project has one run at a time; projects can run in parallel.
 */
export type RunLock = Map<string, string>

/** Live summary of a run in progress, for UI outside the project that owns it. */
export interface ActiveRun {
  kind: 'load' | 'scenario'
  startedAt: number
  projectId: string
  projectName: string
  name: string
  done: number
  total: number
  errors: number
  stopping: boolean
}

export type RunOutcome = 'finished' | 'failed' | 'stopped'

export interface RunQueueProgress {
  current: number
  total: number
}

export interface RunSession {
  logs: string[]
  responses: RunResponse[]
  stats: RunStats
  status: RunStatus
  runningTestId: string | null
  runningName: string
  maxRequests: number
  totalMaxRequests: number
  runQueue: RunQueueProgress | null
  lastHistoryId: string | null
  chartPoints: ChartPoint[]
}

export const EMPTY_STATS: RunStats = { attempts: 0, success: 0, rate_limited: 0, errors: 0 }

export const EMPTY_SESSION: RunSession = {
  logs: [],
  responses: [],
  stats: EMPTY_STATS,
  status: 'idle',
  runningTestId: null,
  runningName: '',
  maxRequests: 0,
  totalMaxRequests: 0,
  runQueue: null,
  lastHistoryId: null,
  chartPoints: [],
}

export function describeBlockingRun(name: string): string {
  return `“${name}” is still running in this project. Stop it before starting another run.`
}

export function mergeStats(base: RunStats, current: RunStats): RunStats {
  const codes = { ...base.status_codes }
  for (const [k, v] of Object.entries(current.status_codes || {})) {
    codes[k] = (codes[k] || 0) + v
  }
  const recent = [...(base.recent_ms || []), ...(current.recent_ms || [])].slice(-60)
  const elapsed = (base.elapsed_s || 0) + (current.elapsed_s || 0)
  const attempts = base.attempts + current.attempts
  return {
    attempts,
    success: base.success + current.success,
    rate_limited: base.rate_limited + current.rate_limited,
    errors: base.errors + current.errors,
    status_codes: codes,
    recent_ms: recent,
    latency_ms: current.latency_ms ?? base.latency_ms,
    elapsed_s: elapsed,
    rps: elapsed > 0 ? Math.round((attempts / elapsed) * 10) / 10 : 0,
  }
}

/** Adds a chart sample when attempts advanced; returns the same array otherwise. */
export function appendChartPoint(points: ChartPoint[], stats: RunStats): ChartPoint[] {
  const latency = stats.latency_ms?.last
  const elapsed = stats.elapsed_s
  if (stats.attempts <= 0 || latency == null || latency < 0 || elapsed == null) return points
  const last = points[points.length - 1]
  const current: StatsSnapshot = { attempts: stats.attempts, elapsed_s: elapsed }
  const rps = last ? deriveInstantRps({ attempts: last.attempt, elapsed_s: last.elapsed }, current) : (stats.rps ?? 0)
  if (rps == null || !Number.isFinite(latency)) return points
  const bad = stats.errors + stats.rate_limited
  return appendBounded(points, {
    attempt: stats.attempts,
    elapsed,
    latency,
    rps,
    errorRate: (bad / stats.attempts) * 100,
    errorCount: bad,
  }, 3600)
}
