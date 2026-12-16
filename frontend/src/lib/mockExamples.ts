import type { MockExample, MockResponse } from '../types'

export type { MockExample }

const EXTRA_STATUSES = [401, 404, 500, 201, 204]

function list(mock: MockResponse): MockExample[] {
  if (mock.examples && mock.examples.length > 0) return mock.examples
  return [{
    name: String(mock.status || 200),
    status: mock.status || 200,
    headers: mock.headers || {},
    body: mock.body || '',
  }]
}

function mirror(mock: MockResponse, example: MockExample, examples: MockExample[], active: number): MockResponse {
  return {
    ...mock,
    enabled: mock.enabled,
    status: example.status,
    headers: example.headers,
    body: example.body,
    examples,
    active,
  }
}

export function selectExample(mock: MockResponse, index: number): MockResponse {
  const examples = list(mock)
  const chosen = examples[index]
  if (!chosen) return mock
  return mirror(mock, chosen, examples, index)
}

export function addExample(mock: MockResponse): MockResponse {
  const examples = list(mock)
  const used = new Set(examples.map((example) => example.status))
  const status = EXTRA_STATUSES.find((code) => !used.has(code)) ?? 200
  const next: MockExample = {
    name: String(status),
    status,
    headers: { 'Content-Type': 'application/json' },
    body: '',
  }
  const all = [...examples, next]
  return mirror(mock, next, all, all.length - 1)
}

export function patchActive(mock: MockResponse, patch: Partial<Pick<MockExample, 'status' | 'headers' | 'body'>>): MockResponse {
  const examples = list(mock)
  const active = Math.min(mock.active ?? 0, examples.length - 1)
  const current = examples[active]
  const status = patch.status ?? current.status
  const name = current.name === String(current.status) ? String(status) : current.name
  const next: MockExample = { ...current, ...patch, status, name }
  const all = examples.slice()
  all[active] = next
  return mirror(mock, next, all, active)
}

/** Keep a captured status beside the others. The same status replaces its example. */
export function captureExample(
  mock: MockResponse | null | undefined,
  captured: { status: number; headers: Record<string, string>; body: string },
): MockResponse {
  const base: MockResponse = mock ?? { enabled: true, status: 200, headers: {}, body: '' }
  const examples = base.examples && base.examples.length
    ? base.examples.slice()
    : (base.body ? list(base) : [])
  const status = captured.status || 200
  const example: MockExample = { name: String(status), status, headers: captured.headers, body: captured.body }
  const existing = examples.findIndex((item) => item.status === status)
  if (existing >= 0) examples[existing] = example
  else examples.push(example)
  const active = existing >= 0 ? existing : examples.length - 1
  return mirror({ ...base, enabled: true }, example, examples, active)
}
