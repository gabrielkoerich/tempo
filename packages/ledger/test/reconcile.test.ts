// The reconciler exists because of two real defects, both of which left the
// system working and silent. These tests reproduce those conditions and assert
// it now speaks up.
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import {
  assertDisposableDatabase,
  createDatabase,
  offrampReturns,
  offramps,
  onramps,
  reserveEntries,
  tokenEvents,
  users,
} from '@acme/db'
import { reconcile } from '@acme/ledger/reconcile'
import { eq, inArray } from 'drizzle-orm'

const databaseUrl = process.env.TEST_DATABASE_URL ?? 'postgres://acme:acme@localhost:5432/acme_test'
assertDisposableDatabase(databaseUrl)

const { db, sql: pg } = createDatabase(databaseUrl, { max: 2 })

const ZERO = `0x${'0'.repeat(40)}`
const ISSUER = `0x${'55'.repeat(20)}` as `0x${string}`
const RETAIL = `0x${'66'.repeat(20)}`
const STRANGER = `0x${'77'.repeat(20)}`
let userId: string

async function clean(): Promise<void> {
  await db.delete(reserveEntries)
  await db.delete(offramps)
  await db.delete(onramps)
  await db.delete(tokenEvents)
}

beforeAll(async () => {
  await clean()
  await db.delete(users).where(inArray(users.address, [RETAIL]))
  const [user] = await db
    .insert(users)
    .values({ address: RETAIL, displayName: 'Reconcile', accountType: 'retail' })
    .returning()
  userId = user!.id
})

afterEach(clean)

afterAll(async () => {
  await clean()
  await db.delete(users).where(eq(users.id, userId))
  await pg.end()
})

async function mint(to: string, amount: bigint, intentId?: string): Promise<void> {
  await db.insert(tokenEvents).values({
    txHash: `0x${crypto.randomUUID().replace(/-/g, '')}${'0'.repeat(32)}`,
    logIndex: 0,
    blockNumber: 1n,
    blockTime: new Date(),
    kind: 'mint',
    fromAddress: ZERO,
    toAddress: to,
    amount: amount.toString(),
    intentId: intentId ?? null,
  })
}

async function settledOnramp(amount: bigint): Promise<string> {
  const id = crypto.randomUUID()
  await db.insert(onramps).values({
    id,
    userId,
    usdCents: Number(amount / 10_000n),
    amount: amount.toString(),
    status: 'minted',
  })
  await db.insert(reserveEntries).values({
    deltaCents: Number(amount / 10_000n),
    reason: 'test',
    onrampId: id,
  })
  return id
}

describe('a healthy ledger reports nothing', () => {
  test('a backed, fully indexed onramp is clean', async () => {
    const id = await settledOnramp(50_000_000n)
    await mint(RETAIL, 50_000_000n, id)

    const result = await reconcile(db, { issuerAddress: ISSUER, chainSupply: 50_000_000n })
    expect(result.findings).toEqual([])
    expect(result.ok).toBe(true)
  })
})

describe('supply nobody paid for', () => {
  test('a mint with no onramp behind it is reported as critical', async () => {
    // Exactly the failure that occurred: a live worker acted on a test fixture
    // and minted, then the intent was deleted. Balances stayed correct, and
    // nothing anywhere raised an error.
    await mint(RETAIL, 1_000_000n)

    const result = await reconcile(db, { issuerAddress: ISSUER, chainSupply: 1_000_000n })
    const finding = result.findings.find((f) => f.kind === 'unauthorized_mint')
    expect(finding?.severity).toBe('critical')
    expect(finding?.amount).toBe('1000000')
  })

  test('customers holding more than the reserve covers is critical', async () => {
    await mint(RETAIL, 10_000_000n)

    const result = await reconcile(db, { issuerAddress: ISSUER, chainSupply: 10_000_000n })
    expect(
      result.findings.some((f) => f.kind === 'under_reserved' && f.severity === 'critical'),
    ).toBe(true)
  })
})

describe('our view drifting from the chain', () => {
  test('indexed holdings not matching on-chain supply is critical', async () => {
    // What the vanished-memo bug produced: the indexer quietly fell behind
    const id = await settledOnramp(20_000_000n)
    await mint(RETAIL, 20_000_000n, id)

    const result = await reconcile(db, { issuerAddress: ISSUER, chainSupply: 99_000_000n })
    const finding = result.findings.find((f) => f.kind === 'supply_drift')
    expect(finding?.severity).toBe('critical')
  })

  test('an onramp marked minted with no mint indexed is flagged', async () => {
    const id = await settledOnramp(5_000_000n)
    // No corresponding token event: we believe we minted, the chain disagrees
    void id

    const result = await reconcile(db, { issuerAddress: ISSUER, chainSupply: 0n })
    expect(result.findings.some((f) => f.kind === 'unconfirmed_mint')).toBe(true)
  })
})

describe('redemptions', () => {
  test('a payout with no burn recorded is critical', async () => {
    // Would mean the dollars and the tokens both exist
    await db.insert(offramps).values({
      id: crypto.randomUUID(),
      userId,
      senderAddress: RETAIL,
      payoutToken: 'bank_6789_0000',
      payoutLast4: '6789',
      amount: '5000000',
      usdCents: 500,
      status: 'payout_sent',
      burnTxHash: null,
      expiresAt: new Date(Date.now() + 3_600_000),
    })

    const result = await reconcile(db, { issuerAddress: ISSUER, chainSupply: 0n })
    const finding = result.findings.find((f) => f.kind === 'payout_without_burn')
    expect(finding?.severity).toBe('critical')
  })

  test('tokens received but not burned for ten minutes is critical', async () => {
    // The user's money has already left their wallet, so this is not just slow
    await db.insert(offramps).values({
      id: crypto.randomUUID(),
      userId,
      senderAddress: RETAIL,
      payoutToken: 'bank_6789_0000',
      payoutLast4: '6789',
      amount: '5000000',
      usdCents: 500,
      status: 'transfer_detected',
      expiresAt: new Date(Date.now() + 3_600_000),
      updatedAt: new Date(Date.now() - 20 * 60_000),
    })

    const result = await reconcile(db, { issuerAddress: ISSUER, chainSupply: 0n })
    expect(result.findings.some((f) => f.kind === 'stalled_redemption')).toBe(true)
  })
})

describe('work the system has given up on', () => {
  test('onramps past the retry cap are surfaced', async () => {
    await db.insert(onramps).values({
      id: crypto.randomUUID(),
      userId,
      usdCents: 1000,
      amount: '10000000',
      status: 'mint_failed',
      attempts: 5,
    })

    const result = await reconcile(db, { issuerAddress: ISSUER, chainSupply: 0n })
    const finding = result.findings.find((f) => f.kind === 'exhausted_retries')
    // A warning, not critical: nothing is wrong with the books, but a customer
    // paid and is waiting.
    expect(finding?.severity).toBe('warning')
  })
})

describe('misdirected redemptions', () => {
  test('a redemption funded by the wrong wallet is critical', async () => {
    // The tokens arrived and cannot be sent back automatically. Nothing
    // settles, so without this check the money is simply quiet.
    const id = crypto.randomUUID()
    await db.insert(offramps).values({
      id,
      userId,
      senderAddress: RETAIL,
      payoutToken: 'bank_6789_0000',
      payoutLast4: '6789',
      amount: '5000000',
      usdCents: 500,
      status: 'awaiting_transfer',
      expiresAt: new Date(Date.now() + 3_600_000),
    })
    await db.insert(tokenEvents).values({
      txHash: `0x${'d1'.repeat(32)}`,
      logIndex: 0,
      blockNumber: 1n,
      blockTime: new Date(),
      kind: 'transfer',
      fromAddress: STRANGER,
      toAddress: ISSUER,
      amount: '5000000',
      intentId: id,
    })

    const result = await reconcile(db, { issuerAddress: ISSUER, chainSupply: 0n })
    const finding = result.findings.find((f) => f.kind === 'misdirected_redemption')
    expect(finding?.severity).toBe('critical')
    expect(finding?.amount).toBe('5000000')
  })

  test('the owner funding their own redemption is not a finding', async () => {
    const id = crypto.randomUUID()
    await db.insert(offramps).values({
      id,
      userId,
      senderAddress: RETAIL,
      payoutToken: 'bank_6789_0000',
      payoutLast4: '6789',
      amount: '5000000',
      usdCents: 500,
      status: 'awaiting_transfer',
      expiresAt: new Date(Date.now() + 3_600_000),
    })
    await db.insert(tokenEvents).values({
      txHash: `0x${'d2'.repeat(32)}`,
      logIndex: 0,
      blockNumber: 1n,
      blockTime: new Date(),
      kind: 'transfer',
      fromAddress: RETAIL,
      toAddress: ISSUER,
      amount: '5000000',
      intentId: id,
    })

    const result = await reconcile(db, { issuerAddress: ISSUER, chainSupply: 0n })
    expect(result.findings.find((f) => f.kind === 'misdirected_redemption')).toBeUndefined()
  })
})

// A memo is an idempotency key, not an authorization, and nothing stops a
// wallet signing the same transfer twice. Only the first arrival settles the
// intent, so the second is the user's tokens sitting with us against nothing.
// The wrong-wallet check cannot see it: the sender is the right one.
// A charge was started and nothing came back. The row may have been charged,
// so it is neither safe to expire nor safe to retry blindly.
describe('a payment whose outcome nobody knows', () => {
  async function attempted(ageMinutes: number, chargeAttempted: boolean): Promise<string> {
    const id = crypto.randomUUID()
    await db.insert(onramps).values({
      id,
      userId,
      usdCents: 100,
      amount: '1000000',
      status: 'created',
      ...(chargeAttempted ? { chargeAttemptedAt: new Date(Date.now() - ageMinutes * 60_000) } : {}),
    })
    return id
  }

  test('an attempt that never resolved is reported', async () => {
    await attempted(30, true)
    const result = await reconcile(db, { issuerAddress: ISSUER, chainSupply: 0n })
    const finding = result.findings.find((f) => f.kind === 'charge_outcome_unknown')
    expect(finding?.severity).toBe('critical')
  })

  test('one still in flight is not', async () => {
    await attempted(0, true)
    const result = await reconcile(db, { issuerAddress: ISSUER, chainSupply: 0n })
    expect(result.findings.find((f) => f.kind === 'charge_outcome_unknown')).toBeUndefined()
  })

  // Nothing was charged, so there is nothing to ask the provider about. The
  // worker expires these instead.
  test('a row that never reached the rail is not', async () => {
    await attempted(60, false)
    const result = await reconcile(db, { issuerAddress: ISSUER, chainSupply: 0n })
    expect(result.findings.find((f) => f.kind === 'charge_outcome_unknown')).toBeUndefined()
  })
})

describe('a redemption funded more than once', () => {
  async function settledRedemption(depositTxHash: string): Promise<string> {
    const id = crypto.randomUUID()
    await db.insert(offramps).values({
      id,
      userId,
      senderAddress: RETAIL,
      payoutToken: 'bank_6789_0000',
      payoutLast4: '6789',
      amount: '5000000',
      receivedAmount: '5000000',
      usdCents: 500,
      status: 'payout_sent',
      depositTxHash,
      expiresAt: new Date(Date.now() + 3_600_000),
    })
    return id
  }

  async function arrival(intentId: string, txHash: string): Promise<void> {
    await db.insert(tokenEvents).values({
      txHash,
      logIndex: 0,
      blockNumber: 1n,
      blockTime: new Date(),
      kind: 'transfer',
      fromAddress: RETAIL,
      toAddress: ISSUER,
      amount: '5000000',
      intentId,
    })
  }

  test('the second transfer is reported, with what it is worth', async () => {
    const settling = `0x${'e1'.repeat(32)}`
    const id = await settledRedemption(settling)
    await arrival(id, settling)
    await arrival(id, `0x${'e2'.repeat(32)}`)

    const result = await reconcile(db, { issuerAddress: ISSUER, chainSupply: 0n })
    const finding = result.findings.find((f) => f.kind === 'overfunded_redemption')
    expect(finding?.severity).toBe('critical')
    expect(finding?.amount).toBe('5000000')
  })

  // Returning the surplus is a chain transfer from the issuer back to the
  // wallet that sent it. Without a record of that, the finding survives the fix
  // and every deploy after it reports a discrepancy that no longer exists.
  test('a surplus that has been sent back is no longer a finding', async () => {
    const settling = `0x${'e4'.repeat(32)}`
    const surplus = `0x${'e5'.repeat(32)}`
    const id = await settledRedemption(settling)
    await arrival(id, settling)
    await arrival(id, surplus)

    const before = await reconcile(db, { issuerAddress: ISSUER, chainSupply: 0n })
    expect(before.findings.find((f) => f.kind === 'overfunded_redemption')).toBeDefined()

    await db.insert(offrampReturns).values({
      depositTxHash: surplus,
      offrampId: id,
      toAddress: RETAIL,
      amount: '5000000',
      returnTxHash: `0x${'e6'.repeat(32)}`,
    })

    const after = await reconcile(db, { issuerAddress: ISSUER, chainSupply: 0n })
    expect(after.findings.find((f) => f.kind === 'overfunded_redemption')).toBeUndefined()
  })

  // Returning one does not excuse another
  test('a second surplus is still reported after the first is returned', async () => {
    const settling = `0x${'e7'.repeat(32)}`
    const returned = `0x${'e8'.repeat(32)}`
    const outstanding = `0x${'e9'.repeat(32)}`
    const id = await settledRedemption(settling)
    await arrival(id, settling)
    await arrival(id, returned)
    await arrival(id, outstanding)

    await db.insert(offrampReturns).values({
      depositTxHash: returned,
      offrampId: id,
      toAddress: RETAIL,
      amount: '5000000',
      returnTxHash: `0x${'ea'.repeat(32)}`,
    })

    const result = await reconcile(db, { issuerAddress: ISSUER, chainSupply: 0n })
    const finding = result.findings.find((f) => f.kind === 'overfunded_redemption')
    expect(finding).toBeDefined()
    expect(finding?.amount).toBe('5000000')
  })

  test('the transfer that settled it is not itself a finding', async () => {
    const settling = `0x${'e3'.repeat(32)}`
    const id = await settledRedemption(settling)
    await arrival(id, settling)

    const result = await reconcile(db, { issuerAddress: ISSUER, chainSupply: 0n })
    expect(result.findings.find((f) => f.kind === 'overfunded_redemption')).toBeUndefined()
  })

  test('a redemption still waiting for its first transfer is not a finding', async () => {
    const id = crypto.randomUUID()
    await db.insert(offramps).values({
      id,
      userId,
      senderAddress: RETAIL,
      payoutToken: 'bank_6789_0000',
      payoutLast4: '6789',
      amount: '5000000',
      usdCents: 500,
      status: 'awaiting_transfer',
      expiresAt: new Date(Date.now() + 3_600_000),
    })

    const result = await reconcile(db, { issuerAddress: ISSUER, chainSupply: 0n })
    expect(result.findings.find((f) => f.kind === 'overfunded_redemption')).toBeUndefined()
  })
})
