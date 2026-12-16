import { describe, expect, it } from 'vitest'
import { addExample, captureExample, selectExample } from './mockExamples'
import type { MockResponse } from '../types'

const baseline: MockResponse = {
  enabled: true,
  status: 200,
  headers: { 'Content-Type': 'application/json' },
  body: '{"ok":true}',
}

describe('mock examples', () => {
  it('serves the selected example and keeps the others', () => {
    const with401 = addExample(baseline)
    expect(with401.examples).toHaveLength(2)
    expect(with401.status).toBe(401)
    const back = selectExample(with401, 0)
    expect(back.status).toBe(200)
    expect(back.body).toBe('{"ok":true}')
    expect(back.active).toBe(0)
  })

  it('keeps an existing example when a different status is captured', () => {
    const saved = captureExample(baseline, { status: 401, headers: {}, body: '{"error":"no"}' })
    expect(saved.examples?.map((example) => example.status)).toEqual([200, 401])
    expect(saved.active).toBe(1)
    expect(saved.body).toBe('{"error":"no"}')
  })
})
