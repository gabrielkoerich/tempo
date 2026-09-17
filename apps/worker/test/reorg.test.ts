// A block at the chain head is not final. The live subscription writes rows
// from there so a user sees their transfer immediately, which means the ledger
// briefly holds events the chain may still drop.
//
// These cover the two properties that make that safe: the confirmed sweep owns
// the cursor, and re-reading a confirmed range is authoritative.
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { assertDisposableDatabase, createDatabase, indexerCursor, tokenEvents } from '@acme/db'
import { and, gte, lte } from 'drizzle-orm'
import { auditWindow, ingest, readCursor } from '../src/indexer.js'

const databaseUrl = process.env.TEST_DATABASE_URL ?? 'postgres://acme:acme@localhost:5432/acme_test'
assertDisposableDatabase(databaseUrl)

const { db, sql: pg } = createDatabase(databaseUrl, { max: 2 })

const ZERO = `0x${'0'.repeat(40)}`
const HOLDER = `0x${'77'.repeat(20)}`
const BASE = 9_000_000n

function event(block: bigint, tag: string) {
  return {
    txHash: `0x${tag.repeat(32).slice(0, 64)}` as `0x${string}`,
    logIndex: 0,
    blockNumber: block,
    kind: 'mint' as const,
    fromAddress: ZERO,
    toAddress: HOLDER,
    amount: 1_000_000n,
    memo: null,
    intentId: null,
  }
}

const times = (block: bigint) => new Map([[block, new Date()]])

async function rowsIn(from: bigint, to: bigint) {
  return db
    .select({ txHash: tokenEvents.txHash })
    .from(tokenEvents)
    .where(and(gte(tokenEvents.blockNumber, from), lte(tokenEvents.blockNumber, to)))
}

async function clean() {
  await db.delete(tokenEvents).where(gte(tokenEvents.blockNumber, BASE))
  await db.delete(indexerCursor)
}

beforeAll(clean)
afterEach(clean)
afterAll(async () => {
  await clean()
  await pg.end()
})

describe('the confirmed sweep owns the cursor', () => {
  test('a live batch does not move it', async () => {
    await ingest(db, [event(BASE + 10n, 'aa')], null, times(BASE + 10n))
    expect(await readCursor(db)).toBeNull()
  })

  test('a confirmed range does move it', async () => {
    await ingest(db, [event(BASE + 1n, 'bb')], { from: BASE, to: BASE + 2n }, times(BASE + 1n))
    expect(await readCursor(db)).toBe(BASE + 2n)
  })

  test('live events are still written, they are just not final', async () => {
    // The point of the live path is latency. It records, it does not conclude.
    await ingest(db, [event(BASE + 10n, 'cc')], null, times(BASE + 10n))
    expect((await rowsIn(BASE, BASE + 20n)).length).toBe(1)
  })

  test('a cursor at the head would make the sweep a no-op', async () => {
    // Regression. The sweep reads to `head - CONFIRMATIONS`, so a cursor parked
    // at the head leaves `from > target` and catchUp returns having done
    // nothing, for as long as live traffic keeps arriving.
    const head = BASE + 100n
    await ingest(db, [event(head, 'dd')], null, times(head))
    const cursor = await readCursor(db)
    const target = head - 2n
    expect(cursor === null || cursor <= target).toBe(true)
  })
})

describe('re-reading a confirmed range is authoritative', () => {
  test('an event the chain no longer reports is removed', async () => {
    // Written live at the head, then reorged away before it confirmed
    await ingest(db, [event(BASE + 5n, 'ee')], null, times(BASE + 5n))
    expect((await rowsIn(BASE, BASE + 9n)).length).toBe(1)

    // The sweep re-reads that range and the chain returns nothing there
    await ingest(db, [], { from: BASE, to: BASE + 9n }, new Map())
    expect((await rowsIn(BASE, BASE + 9n)).length).toBe(0)
  })

  test('the canonical replacement survives and the orphan does not', async () => {
    await ingest(db, [event(BASE + 5n, 'ee')], null, times(BASE + 5n))
    await ingest(db, [event(BASE + 5n, 'ff')], { from: BASE, to: BASE + 9n }, times(BASE + 5n))

    const rows = await rowsIn(BASE, BASE + 9n)
    expect(rows.length).toBe(1)
    expect(rows[0]?.txHash).toBe(`0x${'ff'.repeat(32)}`)
  })

  test('re-reading an unchanged range changes nothing', async () => {
    // Replay is expected to be run freely, so it must be a no-op when correct
    const range = { from: BASE, to: BASE + 9n }
    await ingest(db, [event(BASE + 5n, 'ab')], range, times(BASE + 5n))
    await ingest(db, [event(BASE + 5n, 'ab')], range, times(BASE + 5n))
    expect((await rowsIn(BASE, BASE + 9n)).length).toBe(1)
  })

  test('pruning is confined to the range that was read', async () => {
    await ingest(db, [event(BASE + 50n, 'cd')], null, times(BASE + 50n))
    await ingest(db, [], { from: BASE, to: BASE + 9n }, new Map())
    expect((await rowsIn(BASE + 10n, BASE + 99n)).length).toBe(1)
  })
})

describe('the audit window', () => {
  test('stops short of the unconfirmed head', () => {
    const range = auditWindow(1000n, 2, 100n)
    expect(range?.to).toBe(998n)
  })

  test('looks back exactly one window', () => {
    const range = auditWindow(1000n, 2, 100n)
    expect(range?.from).toBe(898n)
  })

  test('clamps at genesis instead of underflowing', () => {
    // bigint subtraction does not wrap, but a negative `from` would still ask
    // the node for a nonsensical range
    const range = auditWindow(50n, 2, 1000n)
    expect(range?.from).toBe(0n)
    expect(range?.to).toBe(48n)
  })

  test('declines to run before the chain has any confirmed blocks', () => {
    expect(auditWindow(1n, 2, 100n)).toBeNull()
  })
})
