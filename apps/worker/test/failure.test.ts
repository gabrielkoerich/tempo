// Failure injection against a real Postgres.
//
// These exercise the paths that only happen when something goes wrong, a
// crashed worker, a lost response, two workers racing, a transaction that
// expired. They are the cases where money is actually at risk, and they cannot
// be reached by driving the happy path.
//
// The chain is mocked deliberately: the questions here are about our ordering
// and locking, and a mock is the only way to make "the response never came
// back" reproducible.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import {
  assertDisposableDatabase,
  createDatabase,
  offramps,
  onramps,
  reserveEntries,
  tokenEvents,
  users,
} from '@acme/db'
import { encodeMemo, memoKeys } from '@acme/shared/memo'

const keys = memoKeys('test-secret-that-is-long-enough-to-pass')

import { eq, sql } from 'drizzle-orm'
import {
  type Burner,
  mismatchedSenders,
  processOfframps,
  resolveStaleBurns,
} from '../src/burner.js'
import { expireUnpaidOnramps, type Minter, processOnramps, resolveStale } from '../src/minter.js'

// A dedicated database, and that is not incidental.
//
// These tests insert intent rows in states the worker claims. Pointed at the
// live database, a running worker picks them up and mints for real, which is
// exactly what happened once, leaving unbacked supply on chain after the test
// cleanup removed the intent behind it. Test fixtures and a live minter must
// never share a database.
const databaseUrl =
  process.env.TEST_DATABASE_URL ??
  process.env.DATABASE_URL ??
  'postgres://acme:acme@localhost:5432/acme_test'

assertDisposableDatabase(databaseUrl)
const TOKEN = '0x20c0000000000000000000000000000000000099' as const
const ISSUER = '0x00000000000000000000000000000000000f1553' as const

const { db, sql: pg } = createDatabase(databaseUrl, { max: 4 })

let userId: string
let userAddress = ''
const created: string[] = []

beforeAll(async () => {
  const address = `0x${'ab'.repeat(19)}${Math.floor(Math.random() * 200)
    .toString(16)
    .padStart(2, '0')}`
  userAddress = address
  const [user] = await db
    .insert(users)
    .values({ address, displayName: 'Failure Tests', accountType: 'retail' })
    .returning()
  userId = user!.id
})

afterAll(async () => {
  for (const id of created) {
    await db.delete(reserveEntries).where(eq(reserveEntries.onrampId, id))
    await db.delete(reserveEntries).where(eq(reserveEntries.offrampId, id))
    await db.delete(tokenEvents).where(eq(tokenEvents.intentId, id))
    await db.delete(onramps).where(eq(onramps.id, id))
    await db.delete(offramps).where(eq(offramps.id, id))
  }
  await db.delete(users).where(eq(users.id, userId))
  await pg.end()
})

// An onramp already past payment, i.e. ready to mint
async function authorizedOnramp(amount = 1_000_000n): Promise<string> {
  const id = crypto.randomUUID()
  created.push(id)
  await db.insert(onramps).values({
    id,
    userId,
    usdCents: Number(amount / 10_000n),
    amount: amount.toString(),
    status: 'payment_authorized',
  })
  return id
}

async function statusOf(id: string): Promise<string | undefined> {
  const [row] = await db.select().from(onramps).where(eq(onramps.id, id))
  return row?.status
}

// Pretend the indexer saw a settled movement for this intent
async function recordEvent(intentId: string, kind: 'mint' | 'burn', amount: bigint) {
  await db.insert(tokenEvents).values({
    txHash: `0x${crypto.randomUUID().replace(/-/g, '')}${'0'.repeat(32)}`,
    logIndex: 0,
    blockNumber: 1n,
    blockTime: new Date(),
    kind,
    fromAddress: kind === 'mint' ? `0x${'0'.repeat(40)}` : ISSUER,
    toAddress: kind === 'mint' ? `0x${'1'.repeat(40)}` : `0x${'0'.repeat(40)}`,
    amount: amount.toString(),
    memo: encodeMemo(intentId, keys),
    intentId,
  })
}

function countingMinter(behaviour: 'succeed' | 'throw' | 'revert' = 'succeed') {
  const calls: string[] = []
  const minter: Minter = {
    async mintWithMemo({ memo }) {
      calls.push(memo)
      if (behaviour === 'throw') {
        throw new Error('connection reset')
      }
      return {
        transactionHash: `0x${'c'.repeat(64)}`,
        status: behaviour === 'revert' ? 'reverted' : 'success',
      }
    },
  }
  return { minter, calls }
}

describe('two workers racing for one intent', () => {
  test('exactly one mint is submitted', async () => {
    const id = await authorizedOnramp()
    const a = countingMinter()
    const b = countingMinter()

    // Both workers see the same pending intent at the same moment. The claim
    // uses FOR UPDATE SKIP LOCKED, so only one may take it.
    await Promise.all([
      processOnramps(db, a.minter, TOKEN, keys),
      processOnramps(db, b.minter, TOKEN, keys),
    ])

    expect(a.calls.length + b.calls.length).toBe(1)
    expect(await statusOf(id)).toBe('minted')
  })
})

describe('the worker dies mid-mint', () => {
  test('a lost response leaves the intent in flight, never lost and never doubled', async () => {
    const id = await authorizedOnramp()
    const { minter, calls } = countingMinter('throw')

    await processOnramps(db, minter, TOKEN, keys)

    // The transaction may or may not have reached the network, so the outcome
    // is genuinely unknown. It must not be retried yet.
    expect(calls).toHaveLength(1)
    expect(await statusOf(id)).toBe('mint_pending')
  })

  test('a second pass does not resubmit while the deadline stands', async () => {
    const id = await authorizedOnramp()
    const first = countingMinter('throw')
    await processOnramps(db, first.minter, TOKEN, keys)

    const second = countingMinter()
    await processOnramps(db, second.minter, TOKEN, keys)

    // Still in flight: resubmitting here is exactly the double-mint risk
    expect(second.calls).toHaveLength(0)
    expect(await statusOf(id)).toBe('mint_pending')
  })
})

describe('resolving an unknown outcome once the deadline passes', () => {
  test('a mint that did land is recovered, not repeated', async () => {
    const id = await authorizedOnramp()
    const { minter } = countingMinter('throw')
    await processOnramps(db, minter, TOKEN, keys)

    // It actually landed; we just never saw the response
    await recordEvent(id, 'mint', 1_000_000n)
    await db
      .update(onramps)
      .set({ validBefore: new Date(Date.now() - 1000) })
      .where(eq(onramps.id, id))

    const { recovered, retryable } = await resolveStale(db)
    expect(recovered).toBeGreaterThanOrEqual(1)
    expect(retryable).toBe(0)
    expect(await statusOf(id)).toBe('minted')
  })

  test('a mint that never landed becomes retryable', async () => {
    const id = await authorizedOnramp()
    const { minter } = countingMinter('throw')
    await processOnramps(db, minter, TOKEN, keys)

    // Past validBefore with nothing on chain: Tempo rejects the transaction
    // from here on, so it provably never landed and retrying cannot double.
    await db
      .update(onramps)
      .set({ validBefore: new Date(Date.now() - 1000) })
      .where(eq(onramps.id, id))

    const { retryable } = await resolveStale(db)
    expect(retryable).toBeGreaterThanOrEqual(1)
    expect(await statusOf(id)).toBe('mint_failed')
  })

  test('a failure is not retried immediately', async () => {
    const id = await authorizedOnramp()
    const failed = countingMinter('throw')
    await processOnramps(db, failed.minter, TOKEN, keys)
    await db
      .update(onramps)
      .set({ validBefore: new Date(Date.now() - 1000) })
      .where(eq(onramps.id, id))
    await resolveStale(db)
    expect(await statusOf(id)).toBe('mint_failed')

    // Backoff: retrying straight away would hot-loop on whatever caused the
    // failure, paying a fee for each reverted attempt.
    const tooSoon = countingMinter()
    await processOnramps(db, tooSoon.minter, TOKEN, keys)
    expect(tooSoon.calls).toHaveLength(0)
  })

  test('once the backoff has elapsed, the retry mints exactly once', async () => {
    const id = await authorizedOnramp()
    const failed = countingMinter('throw')
    await processOnramps(db, failed.minter, TOKEN, keys)
    await db
      .update(onramps)
      .set({ validBefore: new Date(Date.now() - 1000) })
      .where(eq(onramps.id, id))
    await resolveStale(db)

    // Age the row past the backoff window
    await db
      .update(onramps)
      .set({ updatedAt: new Date(Date.now() - 120_000) })
      .where(eq(onramps.id, id))

    const retry = countingMinter()
    await processOnramps(db, retry.minter, TOKEN, keys)

    expect(retry.calls).toHaveLength(1)
    expect(await statusOf(id)).toBe('minted')
  })

  test('retries are capped, so a doomed mint cannot spin forever', async () => {
    const id = await authorizedOnramp()
    // Simulate a mint that has already failed as many times as we allow
    await db
      .update(onramps)
      .set({
        status: 'mint_failed',
        attempts: 5,
        updatedAt: new Date(Date.now() - 600_000),
      })
      .where(eq(onramps.id, id))

    const { minter, calls } = countingMinter()
    await processOnramps(db, minter, TOKEN, keys)

    // Left for an operator rather than retried indefinitely
    expect(calls).toHaveLength(0)
    expect(await statusOf(id)).toBe('mint_failed')
  })
})

describe('chain truth overrides our own record', () => {
  test('an intent already minted on chain is never minted again', async () => {
    const id = await authorizedOnramp()
    // The memo makes this answerable from the chain rather than from our state
    await recordEvent(id, 'mint', 1_000_000n)

    const { minter, calls } = countingMinter()
    await processOnramps(db, minter, TOKEN, keys)

    expect(calls).toHaveLength(0)
    expect(await statusOf(id)).toBe('minted')
  })
})

describe('a reverted mint is retryable but not double-spent', () => {
  test('revert marks it failed without creating supply', async () => {
    const id = await authorizedOnramp()
    const { minter, calls } = countingMinter('revert')
    await processOnramps(db, minter, TOKEN, keys)

    // One attempt, then it waits: the backoff stops the claim loop picking the
    // same doomed intent up again within the same tick.
    expect(calls).toHaveLength(1)
    expect(await statusOf(id)).toBe('mint_failed')
  })
})

describe('redemption: tokens burn before dollars leave', () => {
  async function detectedOfframp(amount = 5_000_000n): Promise<string> {
    const id = crypto.randomUUID()
    created.push(id)
    await db.insert(offramps).values({
      id,
      userId,
      senderAddress: userAddress,
      payoutToken: 'bank_6789_0000',
      payoutLast4: '6789',
      amount: amount.toString(),
      receivedAmount: amount.toString(),
      usdCents: Number(amount / 10_000n),
      status: 'transfer_detected',
      expiresAt: new Date(Date.now() + 3_600_000),
    })
    return id
  }

  function countingBurner(behaviour: 'succeed' | 'throw' = 'succeed') {
    const calls: string[] = []
    const burner: Burner = {
      async burnWithMemo({ memo }) {
        calls.push(memo)
        if (behaviour === 'throw') {
          throw new Error('connection reset')
        }
        return { transactionHash: `0x${'d'.repeat(64)}`, status: 'success' }
      },
    }
    return { burner, calls }
  }

  test('a failed burn pays out nothing', async () => {
    const id = await detectedOfframp()
    const { burner } = countingBurner('throw')
    await processOfframps(db, burner, TOKEN, ISSUER, keys)

    const [row] = await db.select().from(offramps).where(eq(offramps.id, id))
    expect(row?.status).toBe('burn_pending')
    const debits = await db.select().from(reserveEntries).where(eq(reserveEntries.offrampId, id))
    expect(debits).toHaveLength(0)
  })

  test('a successful burn is followed by exactly one payout', async () => {
    const id = await detectedOfframp()
    const { burner, calls } = countingBurner()
    await processOfframps(db, burner, TOKEN, ISSUER, keys)

    const [row] = await db.select().from(offramps).where(eq(offramps.id, id))
    expect(calls).toHaveLength(1)
    expect(row?.status).toBe('payout_sent')

    const debits = await db.select().from(reserveEntries).where(eq(reserveEntries.offrampId, id))
    expect(debits).toHaveLength(1)
    expect(debits[0]?.deltaCents).toBe(-500)
  })

  test('running the payout step again cannot debit the reserve twice', async () => {
    const id = await detectedOfframp()
    const { burner } = countingBurner()
    await processOfframps(db, burner, TOKEN, ISSUER, keys)
    await processOfframps(db, burner, TOKEN, ISSUER, keys)

    const debits = await db.select().from(reserveEntries).where(eq(reserveEntries.offrampId, id))
    // Enforced by a unique index, not by this code remembering to check
    expect(debits).toHaveLength(1)
  })

  test('a burn that did land is recovered rather than repeated', async () => {
    const id = await detectedOfframp()
    const { burner } = countingBurner('throw')
    await processOfframps(db, burner, TOKEN, ISSUER, keys)

    await recordEvent(id, 'burn', 5_000_000n)
    await db
      .update(offramps)
      .set({ validBefore: new Date(Date.now() - 1000) })
      .where(eq(offramps.id, id))

    const { recovered } = await resolveStaleBurns(db)
    expect(recovered).toBeGreaterThanOrEqual(1)
    const [row] = await db.select().from(offramps).where(eq(offramps.id, id))
    expect(['burned', 'payout_sent']).toContain(row?.status as string)
  })
})

describe('a redemption only settles for the wallet that asked', () => {
  async function awaitingOfframp(amount = 5_000_000n): Promise<string> {
    const id = crypto.randomUUID()
    created.push(id)
    await db.insert(offramps).values({
      id,
      userId,
      senderAddress: userAddress,
      payoutToken: 'bank_6789_0000',
      payoutLast4: '6789',
      amount: amount.toString(),
      usdCents: Number(amount / 10_000n),
      status: 'awaiting_transfer',
      expiresAt: new Date(Date.now() + 3_600_000),
    })
    return id
  }

  async function transferTo(intentId: string, from: string, amount: bigint) {
    await db.insert(tokenEvents).values({
      txHash: `0x${crypto.randomUUID().replace(/-/g, '')}${'0'.repeat(32)}`,
      logIndex: 0,
      blockNumber: 5n,
      blockTime: new Date(),
      kind: 'transfer',
      fromAddress: from,
      toAddress: ISSUER.toLowerCase(),
      amount: amount.toString(),
      intentId,
    })
  }

  test('the owner sending their own tokens settles it', async () => {
    const id = await awaitingOfframp()
    const [user] = await db.select().from(users).where(eq(users.id, userId))
    await transferTo(id, user!.address, 5_000_000n)

    const burner: Burner = {
      async burnWithMemo() {
        return { transactionHash: `0x${'e'.repeat(64)}`, status: 'success' }
      },
    }

    await processOfframps(db, burner, TOKEN, ISSUER, keys)
    const [row] = await db.select().from(offramps).where(eq(offramps.id, id))
    expect(row?.status).toBe('payout_sent')
  })

  test('a stranger paying the memo settles nothing', async () => {
    // Knowing the memo must not be enough. Otherwise anyone could fund someone
    // else's redemption and the payout would go to the intent's owner rather
    // than to whoever actually sent the tokens.
    const id = await awaitingOfframp()
    await transferTo(id, `0x${'99'.repeat(20)}`, 5_000_000n)

    const calls: string[] = []
    const burner: Burner = {
      async burnWithMemo({ memo }) {
        calls.push(memo)
        return { transactionHash: `0x${'f'.repeat(64)}`, status: 'success' }
      },
    }

    await processOfframps(db, burner, TOKEN, ISSUER, keys)

    const [row] = await db.select().from(offramps).where(eq(offramps.id, id))
    expect(row?.status).toBe('awaiting_transfer')
    expect(calls).toHaveLength(0)

    const debits = await db.select().from(reserveEntries).where(eq(reserveEntries.offrampId, id))
    expect(debits).toHaveLength(0)
  })

  test('the mismatched transfer is surfaced, not silently dropped', async () => {
    // The tokens really did arrive, so somebody has to decide what happens.
    const id = await awaitingOfframp()
    const stranger = `0x${'88'.repeat(20)}`
    await transferTo(id, stranger, 5_000_000n)

    const found = await mismatchedSenders(db, ISSUER)
    expect(found.some((row) => row.intentId === id && row.from === stranger)).toBe(true)
  })
})

describe('the payout matches what arrived, not what was asked for', () => {
  async function burnedOfframp(quoted: bigint, received: bigint): Promise<string> {
    const id = crypto.randomUUID()
    created.push(id)
    await db.insert(offramps).values({
      id,
      userId,
      senderAddress: userAddress,
      payoutToken: 'bank_6789_0000',
      payoutLast4: '6789',
      amount: quoted.toString(),
      receivedAmount: received.toString(),
      // The quote, computed when the user asked. Deliberately wrong for what
      // actually arrived.
      usdCents: Number(quoted / 10_000n),
      status: 'burned',
      burnTxHash: `0x${'a'.repeat(64)}`,
      expiresAt: new Date(Date.now() + 3_600_000),
    })
    return id
  }

  const noopBurner: Burner = {
    async burnWithMemo() {
      return { transactionHash: `0x${'b'.repeat(64)}`, status: 'success' }
    },
  }

  test('sending less than quoted pays only for what was sent', async () => {
    // Quote $100, send 1 AcmeUSD. Paying the quote here would be free money:
    // burn one token, collect a hundred dollars.
    const id = await burnedOfframp(100_000_000n, 1_000_000n)

    await processOfframps(db, noopBurner, TOKEN, ISSUER, keys)

    const [debit] = await db.select().from(reserveEntries).where(eq(reserveEntries.offrampId, id))
    expect(debit?.deltaCents).toBe(-100)

    const [row] = await db.select().from(offramps).where(eq(offramps.id, id))
    expect(row?.status).toBe('payout_sent')
    expect(row?.usdCents).toBe(100)
  })

  test('sending more than quoted pays for the larger amount', async () => {
    // The mirror case. Paying the quote would short the user.
    const id = await burnedOfframp(1_000_000n, 50_000_000n)

    await processOfframps(db, noopBurner, TOKEN, ISSUER, keys)

    const [debit] = await db.select().from(reserveEntries).where(eq(reserveEntries.offrampId, id))
    expect(debit?.deltaCents).toBe(-5000)
  })

  test('an amount worth less than a cent pays nothing', async () => {
    const id = await burnedOfframp(1_000_000n, 5_000n)

    await processOfframps(db, noopBurner, TOKEN, ISSUER, keys)

    const debits = await db.select().from(reserveEntries).where(eq(reserveEntries.offrampId, id))
    expect(debits).toHaveLength(0)
    const [row] = await db.select().from(offramps).where(eq(offramps.id, id))
    expect(row?.status).toBe('burned')
  })

  test('sub-cent dust rounds down, leaving the reserve over-covered', async () => {
    // 1.234567 AcmeUSD is 123.4567 cents. Rounding up would pay out more than
    // was burned, which is the unsafe direction.
    const id = await burnedOfframp(2_000_000n, 1_234_567n)

    await processOfframps(db, noopBurner, TOKEN, ISSUER, keys)

    const [debit] = await db.select().from(reserveEntries).where(eq(reserveEntries.offrampId, id))
    expect(debit?.deltaCents).toBe(-123)
  })
})

describe('the books never drift from the flows', () => {
  test('a declined payment leaves no reserve entry', async () => {
    const id = crypto.randomUUID()
    created.push(id)
    await db.insert(onramps).values({
      id,
      userId,
      usdCents: 5000,
      amount: '50000000',
      status: 'payment_failed',
    })
    const entries = await db.select().from(reserveEntries).where(eq(reserveEntries.onrampId, id))
    expect(entries).toHaveLength(0)
  })

  test('reserve entries are unique per intent by construction', async () => {
    const id = await authorizedOnramp()
    await db.insert(reserveEntries).values({ deltaCents: 100, reason: 'test', onrampId: id })
    await db
      .insert(reserveEntries)
      .values({ deltaCents: 100, reason: 'duplicate', onrampId: id })
      .onConflictDoNothing()

    const [count] = await db
      .select({ n: sql<string>`count(*)` })
      .from(reserveEntries)
      .where(eq(reserveEntries.onrampId, id))
    expect(Number(count?.n)).toBe(1)
  })
})

// An onramp that was never charged.
//
// The row is written before the payment rail is called, so a request that died
// in between leaves one behind. Nothing moved it, and the user's activity said
// money was on its way for as long as the row existed.
describe('an onramp that never got as far as a payment', () => {
  async function unpaidOnramp(ageMs: number, chargeAttempted = false): Promise<string> {
    const id = crypto.randomUUID()
    created.push(id)
    await db.insert(onramps).values({
      id,
      userId,
      usdCents: 100,
      amount: '1000000',
      status: 'created',
      createdAt: new Date(Date.now() - ageMs),
      ...(chargeAttempted ? { chargeAttemptedAt: new Date(Date.now() - ageMs) } : {}),
    })
    return id
  }

  test('it expires once it is old enough', async () => {
    const id = await unpaidOnramp(20 * 60_000)
    expect(await expireUnpaidOnramps(db)).toBeGreaterThanOrEqual(1)
    expect(await statusOf(id)).toBe('expired')
  })

  test('a request still in flight is left alone', async () => {
    const id = await unpaidOnramp(30_000)
    await expireUnpaidOnramps(db)
    expect(await statusOf(id)).toBe('created')
  })

  // The window this column exists for: the rail was called and the process died
  // before the authorization committed. It looks exactly like a row that was
  // never charged, and expiring it would discard a payment the user made.
  test('a charge that was started and never resolved is never expired', async () => {
    const id = await unpaidOnramp(60 * 60_000, true)
    await expireUnpaidOnramps(db)
    expect(await statusOf(id)).toBe('created')
  })

  test('the two are told apart by the marker, not by age', async () => {
    const attempted = await unpaidOnramp(60 * 60_000, true)
    const untouched = await unpaidOnramp(60 * 60_000, false)

    await expireUnpaidOnramps(db)

    expect(await statusOf(attempted)).toBe('created')
    expect(await statusOf(untouched)).toBe('expired')
  })

  // The money was taken. Expiring it would be the page saying the payment did
  // not happen while the reserve entry says it did.
  test('a payment already taken is never expired, however old', async () => {
    const id = await authorizedOnramp()
    await db
      .update(onramps)
      .set({ createdAt: new Date(Date.now() - 24 * 60 * 60_000) })
      .where(eq(onramps.id, id))

    await expireUnpaidOnramps(db)
    expect(await statusOf(id)).toBe('payment_authorized')
  })

  // Money taken and tokens not issued. That is a person's problem to look at,
  // and the reconciler reports it. Tidying the row away would hide it.
  test('a mint that ran out of retries is left for an operator', async () => {
    const id = await authorizedOnramp()
    await db
      .update(onramps)
      .set({
        status: 'mint_failed',
        attempts: 5,
        createdAt: new Date(Date.now() - 24 * 60 * 60_000),
      })
      .where(eq(onramps.id, id))

    await expireUnpaidOnramps(db)
    expect(await statusOf(id)).toBe('mint_failed')
  })
})

// Paying for one redemption twice.
//
// A memo is an idempotency key, not an authorization. Nothing stops a wallet
// signing the same transfer again, and the second one is as real as the first:
// the tokens are gone from the user and sitting with the issuer.
describe('a redemption funded more than once', () => {
  async function awaiting(amount: bigint): Promise<string> {
    const id = crypto.randomUUID()
    created.push(id)
    await db.insert(offramps).values({
      id,
      userId,
      senderAddress: userAddress,
      payoutToken: 'bank_6789_0000',
      payoutLast4: '6789',
      amount: amount.toString(),
      usdCents: Number(amount / 10_000n),
      status: 'awaiting_transfer',
      expiresAt: new Date(Date.now() + 3_600_000),
    })
    return id
  }

  async function arrive(intentId: string, amount: bigint, block: bigint) {
    await db.insert(tokenEvents).values({
      txHash: `0x${crypto.randomUUID().replace(/-/g, '')}${'0'.repeat(32)}`,
      logIndex: 0,
      blockNumber: block,
      blockTime: new Date(),
      kind: 'transfer',
      fromAddress: userAddress,
      toAddress: ISSUER.toLowerCase(),
      amount: amount.toString(),
      intentId,
    })
  }

  test('only the first arrival settles it, so the second is never paid out', async () => {
    const id = await awaiting(5_000_000n)
    await arrive(id, 5_000_000n, 10n)
    await arrive(id, 5_000_000n, 11n)

    const burner: Burner = {
      async burnWithMemo() {
        return { transactionHash: `0x${'f'.repeat(64)}`, status: 'success' }
      },
    }
    await processOfframps(db, burner, TOKEN, ISSUER, keys)

    const [row] = await db.select().from(offramps).where(eq(offramps.id, id))
    // One redemption, one payout, for what was asked for
    expect(row?.receivedAmount).toBe('5000000')
    expect(row?.status).toBe('payout_sent')

    // And the second transfer is still sitting with the issuer, unaccounted for
    const [overpaid] = await db
      .select({ total: sql<string>`coalesce(sum(${tokenEvents.amount}), 0)` })
      .from(tokenEvents)
      .where(eq(tokenEvents.intentId, id))
    expect(BigInt(overpaid?.total ?? '0')).toBe(10_000_000n)
  })
})
