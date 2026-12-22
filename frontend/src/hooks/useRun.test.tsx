import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest'
import { api } from '../lib/api'
import type { RunLock, RunOwner } from '../lib/runSession'
import { useRun } from './useRun'
import { useScenarioRun } from './useScenarioRun'
import { MODE_DEFAULTS, type ScenarioParams } from '../types/testModes'

const A: RunOwner = { projectId: 'a', projectName: 'Alpha', environmentId: 'env-a' }
const B: RunOwner = { projectId: 'b', projectName: 'Beta', environmentId: 'env-b' }
const cfg = { concurrency: 1, max_requests: 10, delay: 0, use_min_delay: false }

class FakeSocket {
  static last: FakeSocket
  static byRun: Record<string, FakeSocket> = {}
  onopen?: () => void
  onmessage?: (ev: { data: string }) => void
  onclose?: () => void
  constructor(url: string) {
    FakeSocket.last = this
    FakeSocket.byRun[new URL(url).searchParams.get('run_id')!] = this
     queueMicrotask(() => this.onopen?.())
  }
  close() { this.onclose?.() }
  send(msg: unknown) { this.onmessage?.({ data: JSON.stringify(msg) }) }
}

const stats = (attempts: number) => ({ attempts, success: attempts, rate_limited: 0, errors: 0, elapsed_s: attempts, latency_ms: { avg: 5, min: 5, max: 5, last: 5 } })
const emit = async (run_id: string, attempts: number) => {
  await act(async () => { FakeSocket.byRun[run_id].send({ type: 'stats', run_id, stats: stats(attempts) }); await vi.advanceTimersByTimeAsync(200) })
}
const end = async (run_id: string) => {
  await act(async () => { FakeSocket.byRun[run_id].send({ type: 'log', run_id, message: 'run_finished' }); await vi.advanceTimersByTimeAsync(200) })
}

function setup() {
  const lock: RunLock = new Map()
  const onFinished = vi.fn()
  const hook = renderHook(({ owner }) => ({
    run: useRun(owner, lock, onFinished),
    scenario: useScenarioRun(owner, lock, onFinished),
  }), { initialProps: { owner: A } })
  const flush = (fn: () => unknown) => act(async () => { void fn(); await vi.advanceTimersByTimeAsync(50) })
  return { hook, lock, onFinished, flush, get run() { return hook.result.current.run }, get scenario() { return hook.result.current.scenario } }
}

describe('run ownership', () => {
  let startRun: MockInstance<typeof api.startRun>
  let stopRun: MockInstance<typeof api.stopRun>

  beforeEach(() => {
    vi.useFakeTimers()
    vi.stubGlobal('WebSocket', FakeSocket)
    let n = 0
    startRun = vi.spyOn(api, 'startRun').mockImplementation(async () => ({ run_id: `r${++n}`, mode: 'load', history_id: `h${n}` }))
    stopRun = vi.spyOn(api, 'stopRun').mockResolvedValue({})
    vi.spyOn(api, 'getStatus').mockResolvedValue({ status: 'running' })
    vi.spyOn(api, 'createHistoryGroup').mockResolvedValue({ history_id: 'group' })
    vi.spyOn(api, 'finishHistoryGroup').mockResolvedValue({})
  })
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals() })

  it('keeps a run with the project it started in', async () => {
    const t = setup()
    await t.flush(() => t.run.start('login', 'Login', cfg))
    await emit('r1', 3)
    expect(t.run.stats.attempts).toBe(3)

    t.hook.rerender({ owner: B })
    expect(t.run.status).toBe('idle')
    expect(t.run.stats.attempts).toBe(0)
    expect(t.run.logs).toEqual([])
    expect(t.run.activeRuns[0]).toMatchObject({ projectId: 'a', projectName: 'Alpha', name: 'Login', done: 3, total: 10 })

    await emit('r1', 7)
    t.hook.rerender({ owner: A })
    expect(t.run).toMatchObject({ status: 'running', runningName: 'Login' })
    expect(t.run.stats.attempts).toBe(7)
    expect(t.run.chartPoints).toHaveLength(2)

    t.hook.rerender({ owner: B })
    await end('r1')
    expect(t.onFinished).toHaveBeenCalledWith('a', 'finished')
    expect(t.run.activeRuns).toEqual([])
    expect(t.run.status).toBe('idle')
    t.hook.rerender({ owner: A })
    expect(t.run.status).toBe('finished')
  })

  it('runs a queue against the original project, environment and test data', async () => {
    const t = setup()
    const dataset = { text: 'id\n1' }
    t.hook.rerender({ owner: { ...A, dataset } })
    await t.flush(() => t.run.startAll([
      { testId: 'one', name: 'One', cfg }, { testId: 'two', name: 'Two', cfg },
    ]))
    await emit('r1', 10)
    t.hook.rerender({ owner: B })
    await end('r1')
    expect(startRun).toHaveBeenCalledTimes(2)
    expect(startRun).toHaveBeenLastCalledWith(expect.objectContaining({
      test_id: 'two', project_id: 'a', environment_id: 'env-a', history_id: 'group', dataset,
    }))
    await emit('r2', 4)
    await end('r2')
    t.hook.rerender({ owner: A })
    expect(t.run.status).toBe('finished')
    expect(t.run.stats.attempts).toBe(14)
  })

  it('refuses a second run or scenario in the same project', async () => {
    const t = setup()
    await t.flush(() => t.run.start('login', 'Login', cfg))
    await t.flush(() => t.run.start('other', 'Other', cfg))
    await t.flush(() => t.run.startAll([{ testId: 'x', name: 'X', cfg }, { testId: 'y', name: 'Y', cfg }]))
    const startScenario = vi.spyOn(api, 'startScenario')
    await t.flush(() => t.scenario.start([{ id: 'x', name: 'X' }], MODE_DEFAULTS.scenario as ScenarioParams))
    expect(startRun).toHaveBeenCalledTimes(1)
    expect(startScenario).not.toHaveBeenCalled()

    await t.flush(() => t.run.stop('a'))
    expect(stopRun).toHaveBeenCalledWith('r1')
    expect(t.lock.has('a')).toBe(true) // still draining
    await end('r1')
    expect(t.lock.size).toBe(0)
    expect(t.onFinished).toHaveBeenCalledWith('a', 'stopped')
  })

  it('runs projects in parallel, each with its own results and Stop', async () => {
    const t = setup()
    await t.flush(() => t.run.startAll([{ testId: 'one', name: 'One', cfg }, { testId: 'two', name: 'Two', cfg }]))
    t.hook.rerender({ owner: B })
    await t.flush(() => t.run.start('health', 'Health', cfg))
    expect(t.run.activeRuns.map((r) => r.projectId)).toEqual(['a', 'b'])

    await emit('r1', 10)
    await emit('r2', 4)
    expect(t.run.stats.attempts).toBe(4)

    // A's queue moves on while B is on screen, without touching B.
    await end('r1')
    expect(startRun).toHaveBeenLastCalledWith(expect.objectContaining({ test_id: 'two', project_id: 'a' }))
    await emit('r3', 3)
    expect(t.run).toMatchObject({ status: 'running', runningName: 'Health' })
    expect(t.run.stats.attempts).toBe(4)

    await t.flush(() => t.run.stop('b'))
    expect(stopRun).toHaveBeenCalledTimes(1)
    expect(stopRun).toHaveBeenCalledWith('r2')
    await end('r2')
    expect(t.onFinished).toHaveBeenCalledWith('b', 'stopped')
    expect(t.run.activeRuns).toMatchObject([{ projectId: 'a', name: 'Two', done: 13 }])

    await end('r3')
    expect(t.onFinished).toHaveBeenLastCalledWith('a', 'finished')
    expect(t.lock.size).toBe(0)
  })

  it('runs a scenario in one project next to a load run in another', async () => {
    const t = setup()
    vi.spyOn(api, 'startScenario').mockResolvedValue({ run_id: 's1', mode: 'scenario' })
    await t.flush(() => t.run.start('login', 'Login', cfg))
    t.hook.rerender({ owner: B })
    await t.flush(() => t.scenario.start([{ id: 'x', name: 'X' }], MODE_DEFAULTS.scenario as ScenarioParams))
    expect(t.scenario.busy).toBe(true)
    await t.flush(() => t.scenario.stop('b'))
    expect(stopRun.mock.calls).toEqual([['s1']])
    expect(t.run.activeRuns).toHaveLength(1)
    expect(t.scenario.activeRuns).toMatchObject([{ projectId: 'b', stopping: true }])
  })

  it('does not repeat output of a queued step while polling', async () => {
    const t = setup()
    await t.flush(() => t.run.startAll([{ testId: 'one', name: 'One', cfg }, { testId: 'two', name: 'Two', cfg }]))
    vi.mocked(api.getStatus).mockResolvedValue({ status: 'running', logs: ['GET /one'], responses: [{ status: 200 }] } as any)
    await act(async () => { FakeSocket.last.close(); await vi.advanceTimersByTimeAsync(3100) })
    expect(t.run.logs.filter((line) => line === 'GET /one')).toHaveLength(1)
    expect(t.run.responses).toHaveLength(1)
  })

  it('stops a run whose start request was still in flight', async () => {
    const t = setup()
    let resolve!: (v: any) => void
    startRun.mockImplementationOnce(() => new Promise((r) => { resolve = r }))
    await t.flush(() => t.run.start('login', 'Login', cfg))
    await t.flush(() => t.run.stop('a'))
    await t.flush(() => resolve({ run_id: 'late', mode: 'load', history_id: null }))
    expect(stopRun).toHaveBeenCalledWith('late')
    expect(t.run.status).toBe('stopped')
    expect(t.lock.size).toBe(0)
  })

  it('frees the run slot when the backend has lost the run', async () => {
    const t = setup()
    await t.flush(() => t.run.start('login', 'Login', cfg))
    vi.mocked(api.getStatus).mockRejectedValue(new Error('Run not found'))
    await act(async () => { FakeSocket.last.close(); await vi.advanceTimersByTimeAsync(1100) })
    expect(t.lock.size).toBe(0)
  })

  it('keeps scenario results with their project', async () => {
    const t = setup()
    vi.spyOn(api, 'startScenario').mockResolvedValue({ run_id: 's1', mode: 'scenario' })
    await t.flush(() => t.scenario.start([{ id: 'x', name: 'X' }, { id: 'y', name: 'Y' }], MODE_DEFAULTS.scenario as ScenarioParams))
    expect(api.startScenario).toHaveBeenCalledWith(['x', 'y'], expect.objectContaining({ project_id: 'a', environment_id: 'env-a' }))
    t.hook.rerender({ owner: B })
    expect(t.scenario.busy).toBe(false)
    expect(t.scenario.activeRuns[0]).toMatchObject({ projectId: 'a', name: 'Scenario · 2 steps' })
    vi.mocked(api.getStatus).mockResolvedValue({ status: 'finished', result: { passed: true, steps: [] } as any })
    await act(async () => { await vi.advanceTimersByTimeAsync(600) })
    expect(t.scenario.result).toBeNull()
    t.hook.rerender({ owner: A })
    expect(t.scenario.result).toMatchObject({ passed: true })
  })
})
