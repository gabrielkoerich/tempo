// The admin page's central claim is an identity:
//
//   retail + business + feeManager + issuer + unattributed == totalSupply()
//
// If that does not hold, our view of who holds what has drifted from the chain,
// which is precisely the condition worth catching before issuing more. These
// tests check the buckets classify correctly and that nothing falls between
// them.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { assertDisposableDatabase, createDatabase, tokenEvents, users } from '@acme/db'
import { liabilities } from '@acme/ledger/liabilities'
import { FEE_MANAGER } from '@acme/shared/chain'
import { eq, inArray } from 'drizzle-orm'

const databaseUrl =
  process.env.TEST_DATABASE_URL ??
  process.env.DATABASE_URL ??
  'postgres://acme:acme@localhost:5432/acme_test'

assertDisposableDatabase(databaseUrl)

const { db, sql: pg } = createDatabase(databaseUrl, { max: 2 })

const ZERO = `0x${'0'.repeat(40)}`
const ISSUER = `0x${'11'.repeat(20)}`
const RETAIL = `0x${'22'.repeat(20)}`
const BUSINESS = `0x${'33'.repeat(20)}`
const STRANGER = `0x${'44'.repeat(20)}`
const txHashes: string[] = []

async function mintTo(to: string, amount: bigint): Promise<void> {
  const txHash = `0x${crypto.randomUUID().replace(/-/g, '')}${'0'.repeat(32)}`
  txHashes.push(txHash)
  await db.insert(tokenEvents).values({
    txHash,
    logIndex: 0,
    blockNumber: 1n,
    blockTime: new Date(),
    kind: 'mint',
    fromAddress: ZERO,
    toAddress: to,
    amount: amount.toString(),
  })
}

async function move(
  from: string,
  to: string,
  amount: bigint,
  kind: 'transfer' | 'fee',
): Promise<void> {
  const txHash = `0x${crypto.randomUUID().replace(/-/g, '')}${'0'.repeat(32)}`
  txHashes.push(txHash)
  await db.insert(tokenEvents).values({
    txHash,
    logIndex: 0,
    blockNumber: 2n,
    blockTime: new Date(),
    kind,
    fromAddress: from,
    toAddress: to,
    amount: amount.toString(),
  })
}

beforeAll(async () => {
  await db.delete(tokenEvents)
  await db.insert(users).values([
    { address: RETAIL, displayName: 'Retail', accountType: 'retail' },
    { address: BUSINESS, displayName: 'Business', accountType: 'business' },
  ])

  await mintTo(RETAIL, 100_000_000n) // 100
  await mintTo(BUSINESS, 250_000_000n) // 250
  await mintTo(STRANGER, 7_000_000n) // 7, nobody we know
  await move(RETAIL, FEE_MANAGER.toLowerCase(), 500_000n, 'fee') // 0.5 in fees
  await move(BUSINESS, ISSUER, 40_000_000n, 'transfer') // 40 redeemed, not yet burned
})

afterAll(async () => {
  await db.delete(tokenEvents).where(inArray(tokenEvents.txHash, txHashes))
  await db.delete(users).where(eq(users.address, RETAIL))
  await db.delete(users).where(eq(users.address, BUSINESS))
  await pg.end()
})

describe('liabilities', () => {
  test('customer balances land in the right bucket', async () => {
    const result = await liabilities(db, ISSUER)
    expect(result.retail).toBe(99_500_000n) // 100 less the 0.5 fee
    expect(result.business).toBe(210_000_000n) // 250 less the 40 redeemed
  })

  test('fees are ACME revenue, not a redeemable customer claim', async () => {
    const result = await liabilities(db, ISSUER)
    expect(result.feeManager).toBe(500_000n)
  })

  test('redeemed-but-unburned tokens sit with the issuer, not with users', async () => {
    const result = await liabilities(db, ISSUER)
    expect(result.issuer).toBe(40_000_000n)
  })

  test('an unknown holder is surfaced, never folded into user liabilities', async () => {
    // Someone moved tokens outside our flows. Quietly counting them as a user
    // balance would overstate what customers can redeem.
    const result = await liabilities(db, ISSUER)
    expect(result.unattributed).toBe(7_000_000n)
  })

  test('the buckets account for every token in existence', async () => {
    const result = await liabilities(db, ISSUER)
    const parts =
      result.retail + result.business + result.feeManager + result.issuer + result.unattributed
    expect(parts).toBe(result.total)
    // 100 + 250 + 7 minted, nothing burned
    expect(result.total).toBe(357_000_000n)
  })

  test('a burn reduces the total, and the identity still holds', async () => {
    await db.insert(tokenEvents).values({
      txHash: `0x${crypto.randomUUID().replace(/-/g, '')}${'0'.repeat(32)}`,
      logIndex: 0,
      blockNumber: 3n,
      blockTime: new Date(),
      kind: 'burn',
      fromAddress: ISSUER,
      toAddress: ZERO,
      amount: '40000000',
    })

    const result = await liabilities(db, ISSUER)
    expect(result.issuer).toBe(0n)
    expect(result.total).toBe(317_000_000n)
    const parts =
      result.retail + result.business + result.feeManager + result.issuer + result.unattributed
    expect(parts).toBe(result.total)
  })
})
