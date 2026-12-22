import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { MODE_DEFAULTS, MODE_INFO } from '../types/testModes'
import { ModeParamsForm, estimateModeDuration } from './ModeParamsForm'

describe('ModeParamsForm', () => {
  it.each(MODE_INFO.map((mode) => mode.id))('%s has settings and an estimate', (mode) => {
    render(<ModeParamsForm mode={mode} params={MODE_DEFAULTS[mode]} onChange={() => {}} />)
    expect(screen.getAllByRole('spinbutton').length).toBeGreaterThan(0)
    expect(estimateModeDuration(mode, MODE_DEFAULTS[mode])).not.toBe('?')
  })
})
