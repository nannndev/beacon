import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ActiveRun } from '../lib/runSession'
import { ProjectRunHover } from './ProjectRunHover'

const run: ActiveRun = { kind: 'load', startedAt: 1, projectId: 'a', projectName: 'Alpha', name: 'Login', done: 19, total: 60, errors: 1, stopping: false }
const setup = (value?: ActiveRun) => {
  const onOpen = vi.fn()
  const onStop = vi.fn()
  render(<ProjectRunHover run={value} onOpen={onOpen} onStop={onStop}><button>Alpha</button></ProjectRunHover>)
  return { onOpen, onStop, row: screen.getByRole('button', { name: 'Alpha' }).parentElement! }
}
const card = () => screen.queryByRole('group', { name: 'Run in Alpha' })

describe('ProjectRunHover', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it('shows the run on hover with View results and Stop', () => {
    const { onOpen, onStop, row } = setup(run)
    expect(card()).toBeNull()
    fireEvent.mouseEnter(row)
    expect(card()).toHaveTextContent('Login')
    expect(card()).toHaveTextContent('19 / 60')
    expect(card()).toHaveTextContent('1 error')
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }))
    expect(onStop).toHaveBeenCalledWith(run)
    fireEvent.click(screen.getByRole('button', { name: 'View results' }))
    expect(onOpen).toHaveBeenCalledWith(run)
    expect(card()).toBeNull()
  })

  it('stays open while the pointer crosses to the card, then closes', () => {
    const { row } = setup(run)
    fireEvent.mouseEnter(row)
    fireEvent.mouseLeave(row)
    act(() => { vi.advanceTimersByTime(100) })
    fireEvent.mouseEnter(row)
    act(() => { vi.advanceTimersByTime(500) })
    expect(card()).not.toBeNull()
    fireEvent.mouseLeave(row)
    act(() => { vi.advanceTimersByTime(200) })
    expect(card()).toBeNull()
  })

  it('shows nothing for a project without a run', () => {
    const { row } = setup()
    fireEvent.mouseEnter(row)
    expect(card()).toBeNull()
  })
})
