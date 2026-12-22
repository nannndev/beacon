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
  runId: string | null
  stopRequested: boolean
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

/** Runs scenarios, with results kept per project and the run slot shared with useRun. */
export function useScenarioRun(owner: RunOwner, lock: RunLock, onFinished?: (projectId: string, outcome: RunOutcome) => void) {
  const [sessions, setSessions] = useState<Record<string, ScenarioSession>>({})
  const [active, setActive] = useState<{ projectId: string; projectName: string; stopping: boolean } | null>(null)
  const activeRef = useRef<ActiveScenario | null>(null)
  const ownerRef = useRef(owner)
  ownerRef.current = owner
  const onFinishedRef = useRef(onFinished)
  onFinishedRef.current = onFinished

  const patch = useCallback((projectId: string, change: Partial<ScenarioSession>) => {
    setSessions((prev) => ({ ...prev, [projectId]: { ...(prev[projectId] ?? EMPTY), ...change } }))
  }, [])

  const start = useCallback(async (endpoints: ScenarioEndpoint[], params: ScenarioParams, options: ScenarioOptions = scenarioOptions(params)) => {
    if (lock.current) {
      toast.error(describeBlockingRun(lock.current))
      return
    }
    const run: ActiveScenario = { owner: { ...ownerRef.current }, runId: null, stopRequested: false }
    const { projectId, projectName, environmentId, dataset } = run.owner
    lock.current = { projectId, projectName, name: endpoints.length === 1 ? endpoints[0].name : 'Scenario' }
    activeRef.current = run
    setActive({ projectId, projectName, stopping: false })
    patch(projectId, { busy: true, plan: { params, startedAt: Date.now() }, endpoints, live: null, result: null })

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
      lock.current = null
      activeRef.current = null
      setActive(null)
      patch(projectId, { busy: false })
      onFinishedRef.current?.(projectId, outcome)
    }
  }, [lock, patch])

  const stop = useCallback(async () => {
    const run = activeRef.current
    if (!run) return
    run.stopRequested = true
    try {
      if (run.runId) await api.stopRun(run.runId)
      setActive((current) => current && { ...current, stopping: true })
      toast.info('Stopping scenario…')
    } catch (error: any) {
      toast.error(error?.message || 'Failed to stop scenario')
    }
  }, [])

  /** Clears the results of the project on screen. A run in progress is never cleared. */
  const clear = useCallback(() => {
    const projectId = ownerRef.current.projectId
    if (activeRef.current?.owner.projectId !== projectId) patch(projectId, EMPTY)
  }, [patch])

  const session = sessions[owner.projectId] ?? EMPTY
  const running = active ? sessions[active.projectId] : undefined
  const progress = running?.live?.progress
  const activeRun: ActiveRun | null = active && running
    ? {
        ...active,
        name: running.endpoints.length === 1 ? running.endpoints[0].name : `Scenario · ${running.endpoints.length} steps`,
        done: progress?.completed_flows ?? 0,
        total: progress?.total_flows ?? (running.plan ? running.plan.params.virtual_users * running.plan.params.iterations : 0),
        errors: progress?.failed_flows ?? 0,
      }
    : null

  return { ...session, activeRun, start, stop, clear }
}
