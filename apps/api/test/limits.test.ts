// The counter lives in Postgres so every api machine shares it.
//
// In memory each process kept its own tally, so the effective limit multiplied
// by the number of instances. What starts a second instance is load, which is
// exactly when a limit matters.
import { afterAll, beforeEach, describe, expect, test } from 'bun:test'
import {
  assertDisposableDatabase,
  collectExpiredRateLimits,
  createDatabase,
  rateLimits,
} from '@acme/db'
import { Hono } from 'hono'
import { rateLimit, resetLimits, windowFor } from '../src/limits.js'

const databaseUrl =
  process.env.TEST_DATABASE_URL ??
  process.env.DATABASE_URL ??
  'postgres://acme:acme@localhost:5432/acme_test'

assertDisposableDatabase(databaseUrl)
const { db, sql: pg } = createDatabase(databaseUrl, { max: 4 })

// Two apps over one database is the shape being tested: separate processes,
// separate middleware instances, one shared count
function machine(scope: string, limit: number, windowMs = 60_000) {
  const app = new Hono()
  app.use('*', rateLimit({ db, scope, limit, windowMs }))
  app.get('/', (c) => c.text('ok'))
  return app
}

// These cases run as on Fly, the only place fly-client-ip is trusted
process.env.FLY_APP_NAME = 'acme-usd'
const from = (ip: string) => ({ headers: { 'fly-client-ip': ip } })

beforeEach(() => resetLimits(db))
afterAll(async () => {
  await resetLimits(db)
  await pg.end()
})

describe('a shared counter', () => {
  test('lets a caller through up to the limit', async () => {
    const app = machine('t-basic', 3)
    for (let i = 0; i < 3; i++) {
      expect((await app.request('/', from('1.1.1.1'))).status).toBe(200)
    }
    expect((await app.request('/', from('1.1.1.1'))).status).toBe(429)
  })

  // The reason for the change: two instances must not grant two limits
  test('two machines share one budget, they do not each get their own', async () => {
    const a = machine('t-shared', 4)
    const b = machine('t-shared', 4)

    expect((await a.request('/', from('2.2.2.2'))).status).toBe(200)
    expect((await b.request('/', from('2.2.2.2'))).status).toBe(200)
    expect((await a.request('/', from('2.2.2.2'))).status).toBe(200)
    expect((await b.request('/', from('2.2.2.2'))).status).toBe(200)

    // Five requests against a limit of four, whichever machine took them
    expect((await b.request('/', from('2.2.2.2'))).status).toBe(429)
  })

  test('callers are counted apart', async () => {
    const app = machine('t-apart', 1)
    expect((await app.request('/', from('3.3.3.3'))).status).toBe(200)
    expect((await app.request('/', from('4.4.4.4'))).status).toBe(200)
    expect((await app.request('/', from('3.3.3.3'))).status).toBe(429)
  })

  test('scopes are counted apart, so a read cannot exhaust a payment', async () => {
    const reads = machine('t-reads', 1)
    const money = machine('t-money', 1)
    expect((await reads.request('/', from('5.5.5.5'))).status).toBe(200)
    expect((await money.request('/', from('5.5.5.5'))).status).toBe(200)
  })

  // A client told to back off can only do so if it is told when
  test('a refusal says how long to wait', async () => {
    const app = machine('t-retry', 1)
    await app.request('/', from('6.6.6.6'))
    const refused = await app.request('/', from('6.6.6.6'))
    expect(refused.status).toBe(429)
    expect(Number(refused.headers.get('retry-after'))).toBeGreaterThan(0)
  })

  // A session is the thing being limited. An office behind one address would
  // otherwise share a budget.
  test('a session is counted apart from the address it came from', async () => {
    const app = machine('t-session', 1)
    const cookie = { headers: { cookie: 'accounts_auth=abc', 'fly-client-ip': '7.7.7.7' } }
    expect((await app.request('/', cookie)).status).toBe(200)
    expect((await app.request('/', from('7.7.7.7'))).status).toBe(200)
  })
})

// Tested against a clock passed in rather than the wall clock. The first
// version slept past a fifty millisecond window: it passed locally and failed
// on CI, where two requests straddled the boundary and the second was counted
// in a window of its own.
describe('windows', () => {
  // Windows align to absolute multiples of their length, not to first use, so
  // two callers arriving at different moments land in the same one
  test('two moments inside one window share a key', () => {
    const a = windowFor('k', 60_000, 960_000)
    const b = windowFor('k', 60_000, 1_019_999)
    expect(a.windowed).toBe('k:960000')
    expect(b.windowed).toBe(a.windowed)
  })

  test('a moment past the boundary gets its own', () => {
    const a = windowFor('k', 60_000, 1_000_000)
    const b = windowFor('k', 60_000, 1_060_000)
    expect(a.windowed).not.toBe(b.windowed)
  })

  test('the boundary is exclusive, so a window is exactly its length', () => {
    const start = windowFor('k', 1_000, 5_000)
    expect(windowFor('k', 1_000, 5_999).windowed).toBe(start.windowed)
    expect(windowFor('k', 1_000, 6_000).windowed).not.toBe(start.windowed)
  })

  test('a window expires when it ends, not when it was first written to', () => {
    // Two callers in one window must agree on when it dies, or the later one
    // would extend it and the limit would never reset under steady traffic
    const early = windowFor('k', 60_000, 960_000)
    const late = windowFor('k', 60_000, 1_019_000)
    expect(early.expiresAt.getTime()).toBe(late.expiresAt.getTime())
    expect(early.expiresAt.getTime()).toBe(1_020_000)
  })

  test('different callers never share a window, however aligned', () => {
    expect(windowFor('a', 60_000, 1_000_000).windowed).not.toBe(
      windowFor('b', 60_000, 1_000_000).windowed,
    )
  })

  test('a new window really does start clean', async () => {
    // One window, exhausted, then a key from the next one: a fresh row
    const app = machine('t-window', 1, 60_000)
    expect((await app.request('/', from('8.8.8.8'))).status).toBe(200)
    expect((await app.request('/', from('8.8.8.8'))).status).toBe(429)

    const next = windowFor('t-window:i:8.8.8.8', 60_000, Date.now() + 60_000)
    const rows = await db.select().from(rateLimits)
    expect(rows.some((row) => row.key === next.windowed)).toBe(false)
  })

  test('old rows are collectable, so the table does not grow forever', async () => {
    const app = machine('t-collect', 5, 50)
    await app.request('/', from('9.9.9.9'))
    await Bun.sleep(120)

    expect(await collectExpiredRateLimits(db)).toBeGreaterThan(0)
    const left = await db.select({ key: rateLimits.key }).from(rateLimits)
    expect(left.length).toBe(0)
  })

  test('collecting does not drop a window still in use', async () => {
    const app = machine('t-live', 2, 60_000)
    await app.request('/', from('10.10.10.10'))

    await collectExpiredRateLimits(db)

    await app.request('/', from('10.10.10.10'))
    expect((await app.request('/', from('10.10.10.10'))).status).toBe(429)
  })
})

describe('off Fly', () => {
  test('ignores a fly-client-ip the caller made up', async () => {
    const saved = process.env.FLY_APP_NAME
    delete process.env.FLY_APP_NAME
    try {
      const app = machine('t-spoof', 1)
      const forged = (ip: string) => ({
        headers: { 'fly-client-ip': ip, 'x-forwarded-for': '9.9.9.9' },
      })
      expect((await app.request('/', forged('1.0.0.1'))).status).toBe(200)
      expect((await app.request('/', forged('1.0.0.2'))).status).toBe(429)
    } finally {
      process.env.FLY_APP_NAME = saved
    }
  })
})
