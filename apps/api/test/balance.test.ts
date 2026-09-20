// What an address holds, derived from indexed events rather than read per
// request from the chain.
//
// The cases here are the ones where a transfer is not simply one party paying
// another: paying yourself, paying a fee, being minted to. Each of them has a
// credit leg and a debit leg that have to both be applied.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { assertDisposableDatabase, createDatabase, tokenEvents, users } from '@acme/db'
import { liabilities } from '@acme/ledger/liabilities'
import { eq } from 'drizzle-orm'
import { activityFor, balanceOf } from '../src/queries.js'

const databaseUrl =
  process.env.TEST_DATABASE_URL ??
  process.env.DATABASE_URL ??
  'postgres://acme:acme@localhost:5432/acme_test'

assertDisposableDatabase(databaseUrl)
const { db, sql: pg } = createDatabase(databaseUrl, { max: 4 })

const ZERO = `0x${'0'.repeat(40)}`
// Unique per run, so a shared test database cannot mix two runs together
const suffix = Math.floor(Math.random() * 0xffff)
  .toString(16)
  .padStart(4, '0')
const ME = `0x${'5e'.repeat(18)}${suffix}`
const OTHER = `0x${'a1'.repeat(18)}${suffix}`

const hashes: string[] = []
let block = 0n

async function record(
  kind: 'mint' | 'burn' | 'transfer' | 'fee',
  from: string,
  to: string,
  amount: bigint,
): Promise<void> {
  const txHash = `0x${crypto.randomUUID().replace(/-/g, '')}${'0'.repeat(32)}`
  hashes.push(txHash)
  block += 1n
  await db.insert(tokenEvents).values({
    txHash,
    logIndex: 0,
    blockNumber: block,
    blockTime: new Date(Number(block) * 1000),
    kind,
    fromAddress: from,
    toAddress: to,
    amount: amount.toString(),
    memo: null,
    intentId: null,
  })
}

beforeAll(async () => {
  await db
    .insert(users)
    .values({ address: ME, displayName: 'Balance Tests', accountType: 'retail' })
})

afterAll(async () => {
  for (const hash of hashes) {
    await db.delete(tokenEvents).where(eq(tokenEvents.txHash, hash))
  }
  await db.delete(users).where(eq(users.address, ME))
  await pg.end()
})

describe('a balance derived from events', () => {
  test('a mint credits', async () => {
    await record('mint', ZERO, ME, 10_000_000n)
    expect(await balanceOf(db, ME)).toBe(10_000_000n)
  })

  // The bug this exists for: the sum was one `case`, which stops at its first
  // true branch. A self transfer matched "to me" and took the credit, and the
  // debit leg was never reached, so paying yourself added the whole amount out
  // of nothing and doing it again doubled it.
  test('paying yourself moves nothing', async () => {
    await record('transfer', ME, ME, 10_000_000n)
    expect(await balanceOf(db, ME)).toBe(10_000_000n)
  })

  test('paying yourself repeatedly still moves nothing', async () => {
    for (let i = 0; i < 5; i++) {
      await record('transfer', ME, ME, 10_000_000n)
    }
    expect(await balanceOf(db, ME)).toBe(10_000_000n)
  })

  test('a self transfer is neither a credit nor a debit in the list', async () => {
    const rows = await activityFor(db, ME, 50)
    const selfRows = rows.filter((row) => row.direction === 'self')
    expect(selfRows.length).toBe(6)
    expect(rows.some((row) => row.direction === 'in' && row.kind === 'mint')).toBe(true)
  })

  // The admin page derived balances a different way, and was right. Two
  // definitions of one number is how they came to disagree.
  test('it agrees with the balance the admin page derives', async () => {
    const sheet = await liabilities(db, ZERO)
    const mine = await balanceOf(db, ME)
    expect(sheet.retail).toBeGreaterThanOrEqual(mine)
    expect(mine).toBe(10_000_000n)
  })

  test('a payment out debits, and a fee debits on top of it', async () => {
    await record('transfer', ME, OTHER, 4_000_000n)
    await record('fee', ME, `0x${'fe'.repeat(20)}`, 500_000n)
    expect(await balanceOf(db, ME)).toBe(5_500_000n)
  })

  test('a burn debits', async () => {
    await record('burn', ME, ZERO, 5_500_000n)
    expect(await balanceOf(db, ME)).toBe(0n)
  })
})
