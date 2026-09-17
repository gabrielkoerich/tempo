import { describe, expect, test } from 'bun:test'
import { decodeMemo, encodeMemo, memoKeys } from '@acme/shared/memo'

const keys = memoKeys('test-secret-that-is-long-enough-to-pass')

import { backfillRanges, decodeLogs } from '../src/indexer.js'
import fixture from './mint-receipt.json' with { type: 'json' }
import transferFixture from './transfer-receipt.json' with { type: 'json' }

// The two fixtures come from different tokens, captured in different runs
const MINT_TOKEN = fixture.logs[0]?.address as `0x${string}`
const TRANSFER_TOKEN = transferFixture.logs[0]?.address as `0x${string}`

const logs = fixture.logs.map((log) => ({
  ...log,
  blockNumber: BigInt(log.blockNumber),
})) as never

describe('decoding a real mint receipt', () => {
  const events = decodeLogs(logs, MINT_TOKEN, keys)

  test('a mint emits four logs but only one balance movement on this token', () => {
    // Transfer, TransferWithMemo and Mint all describe the same mint, so
    // counting each would inflate supply threefold. The fourth log is the fee,
    // and the treasury paid it in AlphaUSD, so it belongs to another contract
    // entirely and is not an AcmeUSD movement.
    expect(fixture.logs).toHaveLength(4)
    expect(events).toHaveLength(1)
  })

  test('the mint is recorded once, from the zero address', () => {
    const mints = events.filter((event) => event.kind === 'mint')
    expect(mints).toHaveLength(1)
    expect(mints[0]?.fromAddress).toBe('0x0000000000000000000000000000000000000000')
    expect(mints[0]?.amount).toBe(5_000_000_000n)
  })

  test('a fee paid in another token is not an AcmeUSD movement', () => {
    // The treasury pays its own fees in pathUSD, so that Transfer is emitted by
    // the pathUSD contract. Counting it here would inflate fee revenue and
    // break the supply identity on the admin page.
    const foreign = fixture.logs.filter((log) => log.address !== MINT_TOKEN)
    expect(foreign).toHaveLength(1)
    expect(events.some((event) => event.kind === 'fee')).toBe(false)
  })

  test('supply delta counts the mint exactly once', () => {
    const delta = events
      .filter((event) => event.kind === 'mint')
      .reduce((sum, event) => sum + event.amount, 0n)
    expect(delta).toBe(5_000_000_000n)
  })

  test('every event carries its transaction and log index', () => {
    const expected = fixture.logs[0]?.transactionHash.toLowerCase()
    expect(expected).toBeDefined()
    for (const event of events) {
      expect(event.txHash).toBe(expected as string)
      expect(Number.isInteger(event.logIndex)).toBe(true)
    }
  })
})

describe('memo enrichment', () => {
  test('the mint picks up the memo from its TransferWithMemo pair', () => {
    const mint = decodeLogs(logs, MINT_TOKEN, keys).find((event) => event.kind === 'mint')!
    // This fixture carries a non-intent memo, so it decodes to no intent id
    expect(mint.memo).not.toBeNull()
    expect(mint.intentId).toBeNull()
  })

  test('an intent memo decodes back to its id', () => {
    const id = crypto.randomUUID()
    expect(decodeMemo(encodeMemo(id, keys), keys)).toBe(id)
  })
})

describe('backfill ranges', () => {
  test('covers the span exactly, without gaps or overlap', () => {
    const ranges = backfillRanges(100n, 5_000n)
    expect(ranges[0]?.from).toBe(100n)
    expect(ranges.at(-1)!.to).toBe(5_000n)
    for (let i = 1; i < ranges.length; i++) {
      expect(ranges[i]?.from).toBe((ranges[i - 1]?.to ?? 0n) + 1n)
    }
  })

  test('a single block is one range', () => {
    expect(backfillRanges(42n, 42n)).toEqual([{ from: 42n, to: 42n }])
  })
})

// Regression guard for a bug that shipped and stayed silent.
//
// A TIP-20 memo travels on `TransferWithMemo`, a *separate log* from the
// `Transfer` that moves the balance. The live subscription originally filtered
// to `Transfer`, so every memo was dropped: balances stayed correct, nothing
// errored, and the intent ids that tie a movement to an onramp or redemption
// were silently null. That broke chain-side idempotency and stalled every
// redemption, with no failure anywhere to point at it.
describe('memos require their paired log', () => {
  const full = transferFixture.logs.map((log) => ({
    ...log,
    blockNumber: BigInt(log.blockNumber),
  })) as never

  test('with every log, the transfer carries its intent', () => {
    const events = decodeLogs(full, TRANSFER_TOKEN, keys)
    const transfer = events.find((event) => event.kind === 'transfer')
    expect(transfer?.intentId).toBe(transferFixture.intentId)
    expect(transfer?.memo).toMatch(/^0x[0-9a-f]{64}$/)
  })

  test('filtering to Transfer alone silently loses the memo', () => {
    // This is exactly what a subscription filtered to `Transfer` delivers
    const transferOnly = transferFixture.logs
      .filter((log) => log.topics.length === 3)
      .map((log) => ({ ...log, blockNumber: BigInt(log.blockNumber) })) as never

    const events = decodeLogs(transferOnly, TRANSFER_TOKEN, keys)

    // The balance movement still decodes perfectly, which is why the bug was
    // invisible: the money was right and only the linkage was missing.
    const transfer = events.find((event) => event.kind === 'transfer')
    expect(transfer?.amount).toBe(15_000_000n)
    expect(transfer?.intentId).toBeNull()
    expect(transfer?.memo).toBeNull()
  })

  test('the fee is separated from the payment it paid for', () => {
    const events = decodeLogs(full, TRANSFER_TOKEN, keys)
    expect(events.map((event) => event.kind).sort()).toEqual(['fee', 'transfer'])
    const fee = events.find((event) => event.kind === 'fee')
    expect(fee?.amount).toBe(6_836n)
    // Fees carry no memo, so they must never be attributed to an intent
    expect(fee?.intentId).toBeNull()
  })

  test('memo pairing is keyed per transfer, not per transaction', () => {
    // Two memo'd transfers in one transaction must not swap memos. Pairing is
    // keyed on (tx, from, to, amount), so differing amounts stay distinct.
    const events = decodeLogs(full, TRANSFER_TOKEN, keys)
    const withMemo = events.filter((event) => event.memo !== null)
    expect(withMemo).toHaveLength(1)
    expect(withMemo[0]?.amount).toBe(15_000_000n)
  })
})

// Bridges have been drained by accepting events that looked right without
// checking which contract emitted them. Every ERC-20 emits Transfer with the
// same topic0, so a log from any other token decodes identically here.
describe('forged logs from another contract', () => {
  const real = transferFixture.logs.map((log) => ({
    ...log,
    blockNumber: BigInt(log.blockNumber),
  })) as never

  const IMPOSTOR = '0x20c0000000000000000000000000000000000000' as const

  test('a log from a different token is ignored entirely', () => {
    // Same shape, same topics, same memo. Only the emitting contract differs.
    const forged = transferFixture.logs.map((log) => ({
      ...log,
      address: IMPOSTOR,
      blockNumber: BigInt(log.blockNumber),
    })) as never

    expect(decodeLogs(forged, TRANSFER_TOKEN, keys)).toEqual([])
  })

  test('a forged log mixed in with real ones does not survive', () => {
    const forged = [
      ...transferFixture.logs.map((log) => ({ ...log, blockNumber: BigInt(log.blockNumber) })),
      // An impostor carrying a real-looking transfer into the issuer
      {
        ...transferFixture.logs[0],
        address: IMPOSTOR,
        logIndex: 99,
        blockNumber: BigInt(transferFixture.logs[0]!.blockNumber),
      },
    ] as never

    const events = decodeLogs(forged, TRANSFER_TOKEN, keys)
    // Only the genuine transfer and its fee, never the impostor
    expect(events).toHaveLength(2)
    expect(events.every((event) => event.logIndex !== 99)).toBe(true)
  })

  test('the genuine logs still decode, so the guard is not over-broad', () => {
    expect(decodeLogs(real, TRANSFER_TOKEN, keys)).toHaveLength(2)
  })
})
