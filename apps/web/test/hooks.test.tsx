// Hooks must not sit behind an early return.
//
// Cash out crashed with React error #300 in production. A useQuery had been
// added below `if (offramp) return <Progress/>`, so it ran on the form render
// and not on the progress render, and React refuses a component whose hook
// count changes between renders. The error boundary caught it, so the app did
// not blank, but the screen was still gone.
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

// Lines that call a hook at the top level of a component body
const HOOK_CALL = /^\s{2}(?:const|let)\s+[^=]+=\s*(?:await\s+)?use[A-Z]\w*\s*[(<]/

// Where the component first returns: either a bare return or a guard clause
const EARLY_RETURN = /^\s{2}(?:return\b|if\s*\([^)]*\)\s*\{)/

// Hooks declared after the component's first return, which is the shape that
// crashes. Exported so it can be tested against source it is meant to reject.
export function hooksAfterReturn(body: string): string[] {
  const lines = body.split('\n')
  const offending: string[] = []
  let returned = false

  for (const line of lines) {
    if (!returned && EARLY_RETURN.test(line)) {
      returned = true
      continue
    }
    if (returned && HOOK_CALL.test(line)) {
      offending.push(line.trim())
    }
  }
  return offending
}

describe('the check itself', () => {
  test('accepts hooks declared before the guard', () => {
    expect(
      hooksAfterReturn(`
  const fee = useQuery({ queryKey: ['fee'] })
  if (offramp) {
    return <Progress />
  }
  const parsed = parseAmount(amount)
`),
    ).toEqual([])
  })

  test('rejects the shape that crashed production', () => {
    // Exactly what shipped: the guard, then a hook below it
    const offending = hooksAfterReturn(`
  const intent = useQuery({ queryKey: ['offramp'] })
  if (offramp) {
    return <Progress />
  }
  const feeQuote = useQuery({ queryKey: ['cash-out-fee'] })
`)
    expect(offending).toHaveLength(1)
    expect(offending[0]).toContain('feeQuote')
  })

  test('ignores hooks inside nested callbacks, which are another render', () => {
    expect(
      hooksAfterReturn(`
  if (x) {
    return null
  }
  return (
    <div onClick={() => { const a = useThing() }} />
  )
`),
    ).toEqual([])
  })
})

describe('every screen', () => {
  for (const page of ['AddMoney', 'CashOut', 'Send', 'Wallet', 'Admin', 'SignIn']) {
    test(`${page} declares every hook before it returns`, () => {
      const source = readFileSync(join('apps/web/src/pages', `${page}.tsx`), 'utf8')
      const start = source.indexOf(`export function ${page}(`)
      expect(start).toBeGreaterThan(-1)

      const rest = source.slice(start + 1)
      const nextFn = rest.search(/\n(?:export )?function /)
      const body = rest.slice(0, nextFn === -1 ? undefined : nextFn)

      expect(hooksAfterReturn(body)).toEqual([])
    })
  }
})
