export interface DiffLine {
  kind: 'same' | 'add' | 'del'
  text: string
}

const LINE_CAP = 400

export function prettyBody(body: string): string {
  const trimmed = body.trim()
  if (!trimmed) return body
  try {
    return JSON.stringify(JSON.parse(trimmed), null, 2)
  } catch {
    return body
  }
}

/** Line diff. Bodies over 400 lines are shown whole instead of aligned. */
export function diffLines(before: string, after: string): DiffLine[] {
  const a = before.split('\n')
  const b = after.split('\n')
  if (a.length > LINE_CAP || b.length > LINE_CAP) {
    return [
      { kind: 'del', text: before },
      { kind: 'add', text: after },
    ]
  }
  const next: number[][] = Array.from({ length: a.length + 1 }, () => Array(b.length + 1).fill(0))
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      next[i][j] = a[i] === b[j] ? next[i + 1][j + 1] + 1 : Math.max(next[i + 1][j], next[i][j + 1])
    }
  }
  const out: DiffLine[] = []
  let i = 0
  let j = 0
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      out.push({ kind: 'same', text: a[i] })
      i += 1
      j += 1
    } else if (next[i + 1][j] >= next[i][j + 1]) {
      out.push({ kind: 'del', text: a[i] })
      i += 1
    } else {
      out.push({ kind: 'add', text: b[j] })
      j += 1
    }
  }
  while (i < a.length) out.push({ kind: 'del', text: a[i++] })
  while (j < b.length) out.push({ kind: 'add', text: b[j++] })
  return out
}

export function headerDiff(before: Record<string, string> = {}, after: Record<string, string> = {}): DiffLine[] {
  const keys = [...new Set([...Object.keys(before), ...Object.keys(after)].map((key) => key.toLowerCase()))].sort()
  const valueOf = (record: Record<string, string>, key: string) => {
    const hit = Object.keys(record).find((name) => name.toLowerCase() === key)
    return hit === undefined ? undefined : record[hit]
  }
  const lines: DiffLine[] = []
  for (const key of keys) {
    const left = valueOf(before, key)
    const right = valueOf(after, key)
    if (left === right) lines.push({ kind: 'same', text: `${key}: ${left ?? ''}` })
    else {
      if (left !== undefined) lines.push({ kind: 'del', text: `${key}: ${left}` })
      if (right !== undefined) lines.push({ kind: 'add', text: `${key}: ${right}` })
    }
  }
  return lines
}
