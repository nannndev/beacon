import { fireEvent, render, screen } from '@testing-library/react'
import { useState } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ResultsPanel, type ResultsTab } from './ResultsPanel'

function Harness() {
  const [active, setActive] = useState<ResultsTab>('monitor')
  const [open, setOpen] = useState(false)
  return (
    <ResultsPanel
      active={active}
      onActiveChange={setActive}
      open={open}
      onOpenChange={setOpen}
      tabs={[
        { id: 'monitor', label: 'Live monitor', content: <input aria-label="filter" /> },
        { id: 'response', label: 'Response', content: <p>body</p> },
      ]}
    />
  )
}

describe('ResultsPanel', () => {
  beforeEach(() => {
    const values = new Map<string, string>()
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
    })
  })

  it('opens from a tab and keeps hidden tabs mounted', () => {
    render(<Harness />)
    expect(screen.queryByRole('tabpanel')).toBeNull()
    fireEvent.click(screen.getByRole('tab', { name: 'Live monitor' }))
    fireEvent.change(screen.getByLabelText('filter'), { target: { value: 'kept' } })
    fireEvent.click(screen.getByRole('tab', { name: 'Response' }))
    expect(screen.getByRole('tabpanel')).toHaveTextContent('body')
    fireEvent.click(screen.getByRole('tab', { name: 'Live monitor' }))
    expect(screen.getByLabelText('filter')).toHaveValue('kept')
    fireEvent.click(screen.getByRole('button', { name: 'Collapse results' }))
    expect(screen.queryByRole('tabpanel')).toBeNull()
  })

  it('resizes from the keyboard and remembers the height', () => {
    render(<Harness />)
    fireEvent.click(screen.getByRole('button', { name: 'Expand results' }))
    const handle = screen.getByRole('separator')
    const before = Number(handle.getAttribute('aria-valuenow'))
    fireEvent.keyDown(handle, { key: 'ArrowUp' })
    expect(Number(handle.getAttribute('aria-valuenow'))).toBe(before + 32)
    expect(localStorage.getItem('beacon.ui.resultsHeight')).toBe(String(before + 32))
    fireEvent.keyDown(handle, { key: 'Home' })
    expect(handle).toHaveAttribute('aria-valuenow', '180')
  })
})
