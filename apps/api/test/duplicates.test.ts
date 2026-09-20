// Two clicks, two intents.
//
// Intents are idempotent on an id the client generates, which catches a retried
// request. It does not catch a double click: the page mints a fresh id each
// time, so the id check sees two different intents for the same money and lets
// both through. On an onramp that is a charge nobody meant to make; on a
// redemption the user funds one of them for nothing.
import { afterAll, beforeEach, describe, expect, test } from 'bun:test'
import { assertDisposableDatabase, createDatabase, offramps, onramps, users } from '@acme/db'
import { DUPLICATE_WINDOW_MS, recentOfframp, recentOnramp } from '../src/duplicates.js'

const url = process.env.TEST_DATABASE_URL ?? 'postgres://acme:acme@localhost:5432/acme_test'
assertDisposableDatabase(url)
const { db, sql } = createDatabase(url, { max: 2 })

const ALICE = `0x${'a1'.repeat(20)}`
let userId: string

afterAll(async () => {
  await sql.end()
})

beforeEach(async () => {
  await db.delete(offramps)
  await db.delete(onramps)
  await db.delete(users)
  const [user] = await db.insert(users).values({ address: ALICE, displayName: 'Alice' }).returning()
  userId = user?.id as string
})

async function onramp(usdCents: number, createdAt: Date, status = 'created') {
  await db.insert(onramps).values({
    id: crypto.randomUUID(),
    userId,
    usdCents,
    amount: String(usdCents * 10_000),
    method: 'card',
    status: status as 'created',
    createdAt,
  })
}

describe('a second onramp for the same money, seconds apart', () => {
  test('is refused', async () => {
    await onramp(2500, new Date())
    const refused = await recentOnramp(db, { userId, usdCents: 2500 })
    expect(refused?.status).toBe(409)
    expect(refused?.error).toMatch(/give it a moment/i)
  })

  test('a different amount is not a duplicate', async () => {
    await onramp(2500, new Date())
    expect(await recentOnramp(db, { userId, usdCents: 2600 })).toBeNull()
  })

  // Wanting to add 25 twice in a minute is ordinary. Twice in one breath is not
  test('the same amount later is allowed', async () => {
    await onramp(2500, new Date(Date.now() - DUPLICATE_WINDOW_MS - 1_000))
    expect(await recentOnramp(db, { userId, usdCents: 2500 })).toBeNull()
  })

  test('a finished one does not block a new one', async () => {
    await onramp(2500, new Date(), 'minted')
    expect(await recentOnramp(db, { userId, usdCents: 2500 })).toBeNull()
  })

  test('another user doing the same thing is unaffected', async () => {
    await onramp(2500, new Date())
    const [other] = await db
      .insert(users)
      .values({ address: `0x${'b2'.repeat(20)}`, displayName: 'Other' })
      .returning()
    expect(await recentOnramp(db, { userId: other?.id as string, usdCents: 2500 })).toBeNull()
  })
})

describe('a second redemption for the same tokens, seconds apart', () => {
  async function offramp(amount: string, createdAt: Date, status = 'awaiting_transfer') {
    await db.insert(offramps).values({
      id: crypto.randomUUID(),
      userId,
      senderAddress: ALICE,
      payoutToken: 'bank_6789_0000',
      payoutLast4: '6789',
      amount,
      usdCents: 500,
      status: status as 'awaiting_transfer',
      expiresAt: new Date(Date.now() + 3_600_000),
      createdAt,
    })
  }

  test('is refused', async () => {
    await offramp('5000000', new Date())
    expect((await recentOfframp(db, { userId, amount: '5000000' }))?.status).toBe(409)
  })

  test('a settled one does not block a new one', async () => {
    await offramp('5000000', new Date(), 'payout_sent')
    expect(await recentOfframp(db, { userId, amount: '5000000' })).toBeNull()
  })

  test('the same amount later is allowed', async () => {
    await offramp('5000000', new Date(Date.now() - DUPLICATE_WINDOW_MS - 1_000))
    expect(await recentOfframp(db, { userId, amount: '5000000' })).toBeNull()
  })
})
