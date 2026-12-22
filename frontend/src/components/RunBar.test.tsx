import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import type { ActiveRun } from '../lib/runSession'
import { RunBar } from './RunBar'

const login: ActiveRun = { kind: 'load', startedAt: 1, projectId: 'a', projectName: 'Alpha', name: 'Login', done: 19, total: 60, errors: 0, stopping: false }
const health: ActiveRun = { ...login, startedAt: 2, projectId: 'b', projectName: 'Beta', name: 'Health', done: 3, errors: 2 }

describe('RunBar', () => {
  it('names a single run and its project, and offers Open and Stop', () => {
    const onOpen = vi.fn()
    const onStop = vi.fn()
    render(<RunBar runs={[login]} onOpen={onOpen} onStop={onStop} />)
    expect(screen.getByRole('status')).toHaveTextContent('Login is running in Alpha')
    expect(screen.getByText('19 / 60')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Open Login in Alpha' }))
    fireEvent.click(screen.getByRole('button', { name: 'Stop Login in Alpha' }))
    expect(onOpen).toHaveBeenCalledWith(login)
    expect(onStop).toHaveBeenCalledWith(login)
  })

  it('folds several runs into a summary with a row for each', () => {
    const onStop = vi.fn()
    render(<RunBar runs={[login, health]} onOpen={vi.fn()} onStop={onStop} />)
    expect(screen.getByText('2 runs active')).toBeInTheDocument()
    expect(screen.getByText('Alpha, Beta')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Show runs' }))
    fireEvent.click(screen.getByRole('button', { name: 'Stop Health in Beta' }))
    expect(onStop.mock.calls).toEqual([[health]])
    fireEvent.click(screen.getByRole('button', { name: 'Stop all' }))
    expect(onStop.mock.calls).toEqual([[health], [login], [health]])
  })

  it('shows nothing when idle and blocks Stop while stopping', () => {
    const { rerender } = render(<RunBar runs={[]} onOpen={vi.fn()} onStop={vi.fn()} />)
    expect(screen.queryByRole('button')).toBeNull()
    rerender(<RunBar runs={[{ ...login, stopping: true }]} onOpen={vi.fn()} onStop={vi.fn()} />)
    expect(screen.getByRole('button', { name: 'Stop Login in Alpha' })).toBeDisabled()
  })
})
