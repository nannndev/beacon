import { describe, expect, it } from 'vitest'
import { diffLines, headerDiff, prettyBody } from './sendDiff'

describe('send diff', () => {
  it('marks the line that changed and pretty-prints json', () => {
    const lines = diffLines(prettyBody('{"id":1,"ok":true}'), prettyBody('{"id":2,"ok":true}'))
    expect(lines.some((line) => line.kind === 'del' && line.text.includes('"id": 1'))).toBe(true)
    expect(lines.some((line) => line.kind === 'add' && line.text.includes('"id": 2'))).toBe(true)
    expect(lines.some((line) => line.kind === 'same' && line.text.includes('"ok"'))).toBe(true)
  })

  it('shows a header that only the later send has', () => {
    const lines = headerDiff({ 'content-type': 'application/json' }, { 'content-type': 'application/json', 'x-request-id': 'abc' })
    expect(lines).toContainEqual({ kind: 'add', text: 'x-request-id: abc' })
    expect(lines.some((line) => line.kind === 'same' && line.text.startsWith('content-type'))).toBe(true)
  })
})