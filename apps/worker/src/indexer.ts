import type { Database } from '@acme/db'
import { indexerCursor, tokenEvents } from '@acme/db'
import { FEE_MANAGER } from '@acme/shared/chain'
import { createLogger } from '@acme/shared/log'
import { decodeMemo, type MemoKeys } from '@acme/shared/memo'
import { and, gte, isNull, lte, sql } from 'drizzle-orm'
import { type Address, decodeEventLog, type Hex, zeroAddress } from 'viem'
import { Abis } from 'viem/tempo'

const log = createLogger('worker')

const CURSOR_ID = 'acme_usd'

// Largest block span to request in one getLogs call
const BACKFILL_CHUNK = 2_000n

// Fail at boot if the SDK's ABI drops one, not on the first log we cannot decode
function tip20Event(name: string) {
  const event = Abis.tip20.find((entry) => entry.type === 'event' && entry.name === name)
  if (!event) {
    throw new Error(`tip20 ABI has no ${name} event`)
  }
  return event
}

const transferEvent = tip20Event('Transfer')
const transferWithMemoEvent = tip20Event('TransferWithMemo')

type RawLog = {
  address: Address
  blockNumber: bigint
  transactionHash: Hex
  logIndex: number
  topics: readonly Hex[]
  data: Hex
}

export type IngestedEvent = {
  txHash: string
  logIndex: number
  blockNumber: bigint
  kind: 'transfer' | 'mint' | 'burn' | 'fee'
  fromAddress: string
  toAddress: string
  amount: bigint
  memo: string | null
  intentId: string | null
}

// A mint emits Transfer, TransferWithMemo and Mint for one movement, so only Transfer is counted.
//
// `token` is required and every log is checked against it. Callers already
// filter by address, but every ERC-20 emits Transfer with the same topic0, so a
// log from any other contract decodes identically. Trusting the caller to have
// filtered is how bridges have been drained: accept an event that looks right,
// pay out against it, never verify which contract emitted it.
export function decodeLogs(
  logs: readonly RawLog[],
  token: Address,
  keys: MemoKeys,
): IngestedEvent[] {
  const expected = token.toLowerCase()
  const own = logs.filter((entry) => {
    if (entry.address?.toLowerCase() === expected) {
      return true
    }
    // A forged log claiming to be ours. Bridges have been drained by trusting
    // the event and ignoring which contract emitted it.
    log.warn('ignoring log from another contract', { from: entry.address, expected })
    return false
  })

  // Memo per (tx, from, to, amount), harvested from TransferWithMemo first
  const memos = new Map<string, Hex>()
  for (const log of own) {
    try {
      const decoded = decodeEventLog({
        abi: [transferWithMemoEvent],
        data: log.data,
        topics: log.topics as [Hex, ...Hex[]],
      })
      const args = decoded.args as unknown as {
        from: Address
        to: Address
        amount: bigint
        memo: Hex
      }
      memos.set(memoKey(log.transactionHash, args.from, args.to, args.amount), args.memo)
    } catch {
      // Not a memo event, the transfer pass below handles it
    }
  }

  const events: IngestedEvent[] = []
  for (const log of own) {
    let args: { from: Address; to: Address; amount: bigint }
    try {
      const decoded = decodeEventLog({
        abi: [transferEvent],
        data: log.data,
        topics: log.topics as [Hex, ...Hex[]],
      })
      args = decoded.args as unknown as typeof args
    } catch {
      continue
    }

    const from = args.from.toLowerCase()
    const to = args.to.toLowerCase()
    const memo = memos.get(memoKey(log.transactionHash, args.from, args.to, args.amount)) ?? null

    events.push({
      txHash: log.transactionHash.toLowerCase(),
      logIndex: log.logIndex,
      blockNumber: log.blockNumber,
      kind: classify(from, to),
      fromAddress: from,
      toAddress: to,
      amount: args.amount,
      memo,
      intentId: decodeMemo(memo, keys),
    })
  }
  return events
}

function memoKey(txHash: Hex, from: Address, to: Address, amount: bigint): string {
  return `${txHash.toLowerCase()}:${from.toLowerCase()}:${to.toLowerCase()}:${amount}`
}

function classify(from: string, to: string): IngestedEvent['kind'] {
  if (from === zeroAddress) {
    return 'mint'
  }
  if (to === zeroAddress) {
    return 'burn'
  }
  // Fees land at the Fee Manager, counting them as payments overstates liabilities
  if (to === FEE_MANAGER.toLowerCase()) {
    return 'fee'
  }
  return 'transfer'
}

// Keyed on (txHash, logIndex) so replaying a range is harmless.
//
// `throughBlock` is null for the live subscription. Live logs arrive at the
// chain head with no confirmations, and moving the cursor there would mean two
// things, both bad: the safety sweep reads to `head - CONFIRMATIONS`, so a
// cursor at the head makes every sweep a no-op while traffic flows, and a block
// that is later reorged away is never re-read because the cursor has passed it.
//
// So only the confirmed backfill owns the cursor. Live ingest exists for
// latency, letting a user see their transfer immediately, and every row it
// writes is re-read and reconciled by the sweep a few blocks later.
export async function ingest(
  db: Database,
  events: readonly IngestedEvent[],
  range: { from: bigint; to: bigint } | null,
  blockTimes: ReadonlyMap<bigint, Date>,
): Promise<number> {
  return db.transaction(async (tx) => {
    // Re-reading a confirmed range makes it authoritative: anything we hold in
    // that range which the chain no longer reports was reorged away, and has to
    // go. Without this a replay could only add, so a bad row was permanent and
    // the only repair was dropping the whole table.
    //
    // The live path passes null and never prunes, because it sees one batch of
    // logs rather than an exhaustive read of a range.
    if (range !== null) {
      // Row-value comparison, not an array parameter. Passing a text array and
      // comparing a concatenation makes Postgres parse each element as an array
      // literal, which fails on a hex string.
      const keep = events.map((event) => sql`(${event.txHash}, ${event.logIndex})`)
      await tx
        .delete(tokenEvents)
        .where(
          and(
            gte(tokenEvents.blockNumber, range.from),
            lte(tokenEvents.blockNumber, range.to),
            keep.length > 0
              ? sql`(${tokenEvents.txHash}, ${tokenEvents.logIndex}) not in (${sql.join(keep, sql`, `)})`
              : sql`true`,
          ),
        )
    }

    if (events.length > 0) {
      await tx
        .insert(tokenEvents)
        .values(
          events.map((event) => ({
            txHash: event.txHash,
            logIndex: event.logIndex,
            blockNumber: event.blockNumber,
            blockTime: blockTimes.get(event.blockNumber) ?? new Date(),
            kind: event.kind,
            fromAddress: event.fromAddress,
            toAddress: event.toAddress,
            amount: event.amount.toString(),
            memo: event.memo,
            intentId: event.intentId,
          })),
        )
        // A replay can repair a null memo, never overwrite one
        .onConflictDoUpdate({
          target: [tokenEvents.txHash, tokenEvents.logIndex],
          set: { memo: sql`excluded.memo`, intentId: sql`excluded.intent_id` },
          where: isNull(tokenEvents.memo),
        })
    }

    if (range !== null) {
      await tx
        .insert(indexerCursor)
        .values({ id: CURSOR_ID, lastBlock: range.to })
        .onConflictDoUpdate({
          target: indexerCursor.id,
          set: { lastBlock: range.to, updatedAt: new Date() },
          // Never rewind, a late backfill batch must not undo later progress
          where: sql`${indexerCursor.lastBlock} < ${range.to}`,
        })
    }

    return events.length
  })
}

// The trailing window an audit pass re-reads. Never crosses the confirmed head,
// and clamps at genesis rather than underflowing to a huge unsigned range.
export function auditWindow(
  head: bigint,
  confirmations: number,
  window: bigint,
): { from: bigint; to: bigint } | null {
  const to = head - BigInt(confirmations)
  if (to < 0n) {
    return null
  }
  return { from: to > window ? to - window : 0n, to }
}

export async function readCursor(db: Database): Promise<bigint | null> {
  const rows = await db.select().from(indexerCursor)
  const row = rows.find((entry) => entry.id === CURSOR_ID)
  return row ? row.lastBlock : null
}

export function backfillRanges(from: bigint, to: bigint): { from: bigint; to: bigint }[] {
  const ranges: { from: bigint; to: bigint }[] = []
  for (let start = from; start <= to; start += BACKFILL_CHUNK) {
    const end = start + BACKFILL_CHUNK - 1n
    ranges.push({ from: start, to: end > to ? to : end })
  }
  return ranges
}

// Minimal client surface the range ingest needs
type LogReader = {
  getLogs: (args: { address: Address; fromBlock: bigint; toBlock: bigint }) => Promise<unknown[]>
  getBlock: (args: { blockNumber: bigint }) => Promise<{ timestamp: bigint }>
}

// Shared by the worker and the replay command so the two cannot drift
export async function ingestRange(
  db: Database,
  client: LogReader,
  token: Address,
  keys: MemoKeys,
  from: bigint,
  to: bigint,
  onProgress?: (range: { from: bigint; to: bigint; events: number }) => void,
): Promise<{ events: number; txHashes: string[] }> {
  let events = 0
  const txHashes: string[] = []

  for (const range of backfillRanges(from, to)) {
    const logs = await client.getLogs({ address: token, fromBlock: range.from, toBlock: range.to })
    const decoded = decodeLogs(logs as never, token, keys)

    // Timestamps are not on logs, and only blocks with events need one
    const blockTimes = new Map<bigint, Date>()
    for (const blockNumber of new Set(decoded.map((event) => event.blockNumber))) {
      const block = await client.getBlock({ blockNumber })
      blockTimes.set(blockNumber, new Date(Number(block.timestamp) * 1000))
    }

    await ingest(db, decoded, range, blockTimes)
    events += decoded.length
    for (const event of decoded) {
      txHashes.push(event.txHash)
    }
    onProgress?.({ from: range.from, to: range.to, events: decoded.length })
  }

  return { events, txHashes }
}

export { CURSOR_ID, transferEvent, transferWithMemoEvent }
