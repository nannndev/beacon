import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { RunBar } from './RunBar'

const run = { projectId: 'a', projectName: 'Alpha', name: 'Login', done: 19, total: 60, errors: 0, stopping: false }

describe('RunBar', () => {
  it('names the run and its project, and offers Open and Stop', () => {
    const onOpen = vi.fn()
    const onStop = vi.fn()
    render(<RunBar run={run} onOpen={onOpen} onStop={onStop} />)
    expect(screen.getByRole('status')).toHaveTextContent('Login is running in Alpha')
    expect(screen.getByText('19 / 60')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Open' }))
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }))
    expect(onOpen).toHaveBeenCalledOnce()
    expect(onStop).toHaveBeenCalledOnce()
  })

  it('shows nothing when idle and blocks Stop while stopping', () => {
    const { rerender } = render(<RunBar run={null} onOpen={vi.fn()} onStop={vi.fn()} />)
    expect(screen.queryByRole('button')).toBeNull()
    rerender(<RunBar run={{ ...run, stopping: true }} onOpen={vi.fn()} onStop={vi.fn()} />)
    expect(screen.getByRole('button', { name: 'Stop' })).toBeDisabled()
  })
})
