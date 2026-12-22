import { useCallback, useRef, useState } from 'react'
import { api, type ScenarioOptions, type ScenarioResult, type ScenarioRunStatus } from '../lib/api'
import { describeBlockingRun, type ActiveRun, type RunLock, type RunOutcome, type RunOwner } from '../lib/runSession'
import { toast } from '../components/ui/toast'
import type { ScenarioParams } from '../types/testModes'

export interface ScenarioEndpoint {
  id: string
  name: string
  method?: string
  targetType?: 'api' | 'web'
}

export interface ScenarioSession {
  busy: boolean
  plan: { params: ScenarioParams; startedAt: number } | null
  endpoints: ScenarioEndpoint[]
  live: ScenarioRunStatus | null
  result: ScenarioResult | null
}

const EMPTY: ScenarioSession = { busy: false, plan: null, endpoints: [], live: null, result: null }
const POLL_MS = 500

interface ActiveScenario {
  owner: RunOwner
  startedAt: number
  runId: string | null
  stopRequested: boolean
  stopping: boolean
}

export function scenarioOptions(params: ScenarioParams): ScenarioOptions {
  return {
    continue_on_error: params.continue_on_error,
    virtual_users: params.virtual_users,
    iterations: params.iterations,
    ramp_up_s: params.ramp_up_s,
    think_time_ms: params.think_time_ms,
    retries: params.retries,
    retry_delay: params.retry_delay_ms / 1000,
    stop_failure_pct: params.stop_failure_pct,
  }
}

/** Runs scenarios, with results kept per project and each project's run slot shared with useRun. */
export function useScenarioRun(owner: RunOwner, lock: RunLock, onFinished?: (projectId: string, outcome: RunOutcome) => void) {
  const [sessions, setSessions] = useState<Record<string, ScenarioSession>>({})
  const runsRef = useRef(new Map<string, ActiveScenario>())
  const [runs, setRuns] = useState<ActiveScenario[]>([])
  const publishRuns = useCallback(() => setRuns([...runsRef.current.values()]), [])
  const ownerRef = useRef(owner)
  ownerRef.current = owner
  const onFinishedRef = useRef(onFinished)
  onFinishedRef.current = onFinished

  const patch = useCallback((projectId: string, change: Partial<ScenarioSession>) => {
    setSessions((prev) => ({ ...prev, [projectId]: { ...(prev[projectId] ?? EMPTY), ...change } }))
  }, [])

  const start = useCallback(async (endpoints: ScenarioEndpoint[], params: ScenarioParams, options: ScenarioOptions = scenarioOptions(params)) => {
    const run: ActiveScenario = { owner: { ...ownerRef.current }, startedAt: Date.now(), runId: null, stopRequested: false, stopping: false }
    const { projectId, environmentId, dataset } = run.owner
    const blocking = lock.get(projectId)
    if (blocking !== undefined) {
      toast.error(describeBlockingRun(blocking))
      return
    }
    lock.set(projectId, endpoints.length === 1 ? endpoints[0].name : 'Scenario')
    runsRef.current.set(projectId, run)
    publishRuns()
    patch(projectId, { busy: true, plan: { params, startedAt: run.startedAt }, endpoints, live: null, result: null })

    let outcome: RunOutcome = 'failed'
    try {
      const { run_id } = await api.startScenario(endpoints.map((e) => e.id), {
        ...options,
        project_id: projectId,
        ...(environmentId ? { environment_id: environmentId } : {}),
        ...(dataset ? { dataset } : {}),
      })
      run.runId = run_id
      if (run.stopRequested) await api.stopRun(run_id)
      for (;;) {
        await new Promise((resolve) => setTimeout(resolve, POLL_MS))
        let state: ScenarioRunStatus
        try {
          state = await api.getStatus(run_id)
        } catch (error: any) {
          // A missed poll does not mean the run ended; only give up when it is really gone.
          if (/run not found/i.test(error?.message || '')) throw error
          continue
        }
        patch(projectId, { live: state })
        if (state.status && state.status !== 'running' && state.status !== 'stopping') {
          if (!state.result) throw new Error('Scenario finished without a result')
          patch(projectId, { result: state.result })
          outcome = state.result.stopped ? 'stopped' : state.result.passed ? 'finished' : 'failed'
          break
        }
      }
    } catch (error: any) {
      toast.error(error?.message || 'Scenario failed')
    } finally {
      lock.delete(projectId)
      runsRef.current.delete(projectId)
      publishRuns()
      patch(projectId, { busy: false })
      onFinishedRef.current?.(projectId, outcome)
    }
  }, [lock, patch, publishRuns])

  /** Stops the scenario of one project. Runs in other projects continue. */
  const stop = useCallback(async (projectId: string) => {
    const run = runsRef.current.get(projectId)
    if (!run) return
    run.stopRequested = true
    try {
      if (run.runId) await api.stopRun(run.runId)
      run.stopping = true
      publishRuns()
      toast.info(`Stopping scenario in ${run.owner.projectName}…`)
    } catch (error: any) {
      toast.error(error?.message || 'Failed to stop scenario')
    }
  }, [publishRuns])

  /** Clears the results of the project on screen. A run in progress is never cleared. */
  const clear = useCallback(() => {
    const projectId = ownerRef.current.projectId
    if (!runsRef.current.has(projectId)) patch(projectId, EMPTY)
  }, [patch])

  const session = sessions[owner.projectId] ?? EMPTY
  const activeRuns = runs.map((run): ActiveRun => {
    const { endpoints, live, plan } = sessions[run.owner.projectId] ?? EMPTY
    const progress = live?.progress
    return {
      kind: 'scenario',
      startedAt: run.startedAt,
      projectId: run.owner.projectId,
      projectName: run.owner.projectName,
      name: endpoints.length === 1 ? endpoints[0].name : `Scenario · ${endpoints.length} steps`,
      done: progress?.completed_flows ?? 0,
      total: progress?.total_flows ?? (plan ? plan.params.virtual_users * plan.params.iterations : 0),
      errors: progress?.failed_flows ?? 0,
      stopping: run.stopping,
    }
  })

  return { ...session, activeRuns, start, stop, clear }
}
