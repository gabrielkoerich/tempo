import { type Database, onramps, tokenEvents, users } from '@acme/db'
import { TX_VALIDITY_SECONDS } from '@acme/shared/chain'
import { assertOnrampTransition } from '@acme/shared/intents'
import { createLogger } from '@acme/shared/log'
import { encodeMemo, type MemoKeys } from '@acme/shared/memo'
import { and, eq, inArray, isNull, lt, sql } from 'drizzle-orm'
import type { Address } from 'viem'

const log = createLogger('worker')

// Each reverted attempt still pays a fee, so cap retries and park for an operator
const MAX_ATTEMPTS = 5
const RETRY_BACKOFF_SECONDS = 30

export type Minter = {
  mintWithMemo: (args: {
    token: Address
    to: Address
    amount: bigint
    memo: `0x${string}`
    validBefore: number
    // What the network charged us, in pathUSD base units. ACME pays this so a
    // user with no AcmeUSD yet can still be given some
  }) => Promise<{
    transactionHash: string
    status: 'success' | 'reverted'
    feePaid?: bigint | undefined
  }>
}

// The memo is deterministic, so the chain can say whether this already minted
export async function processOnramps(
  db: Database,
  minter: Minter,
  token: Address,
  keys: MemoKeys,
  limit = 5,
): Promise<number> {
  let processed = 0

  for (let i = 0; i < limit; i++) {
    const claimed = await claimNext(db)
    if (!claimed) {
      break
    }
    await mintFor(db, minter, token, claimed, keys)
    processed++
  }

  return processed
}

type Claimed = {
  id: string
  amount: bigint
  address: Address
  validBefore: Date
}

// SKIP LOCKED stops two workers taking the same row, and the deadline is
// committed before broadcast so an unknown outcome stays decidable
async function claimNext(db: Database): Promise<Claimed | undefined> {
  return db.transaction(async (tx) => {
    const rows = await tx.execute(sql`
      select o.id, o.amount, u.address
      from ${onramps} o
      join ${users} u on u.id = o.user_id
      where (
        o.status = 'payment_authorized'
        or (
          o.status = 'mint_failed'
          and o.attempts < ${MAX_ATTEMPTS}
          and o.updated_at < now() - make_interval(secs => ${RETRY_BACKOFF_SECONDS})
        )
      )
      order by o.created_at
      limit 1
      for update of o skip locked
    `)

    const row = (rows as unknown as { id: string; amount: string; address: string }[])[0]
    if (!row) {
      return undefined
    }

    const validBefore = new Date(Date.now() + TX_VALIDITY_SECONDS * 1000)

    assertOnrampTransition('payment_authorized', 'mint_pending')
    await tx
      .update(onramps)
      .set({
        status: 'mint_pending',
        validBefore,
        attempts: sql`${onramps.attempts} + 1`,
        updatedAt: new Date(),
      })
      .where(eq(onramps.id, row.id))

    return {
      id: row.id,
      amount: BigInt(row.amount),
      address: row.address as Address,
      validBefore,
    }
  })
}

async function mintFor(
  db: Database,
  minter: Minter,
  token: Address,
  claimed: Claimed,
  keys: MemoKeys,
) {
  // Check the chain, not our own state, before sending a second mint
  const already = await findMintedEvent(db, claimed.id)
  if (already) {
    await settle(db, claimed.id, already.txHash)
    return
  }

  try {
    const receipt = await minter.mintWithMemo({
      token,
      to: claimed.address,
      amount: claimed.amount,
      memo: encodeMemo(claimed.id, keys),
      validBefore: Math.floor(claimed.validBefore.getTime() / 1000),
    })

    if (receipt.status !== 'success') {
      await fail(db, claimed.id, `mint reverted (${receipt.transactionHash})`)
      return
    }

    await settle(db, claimed.id, receipt.transactionHash, receipt.feePaid)
  } catch (error) {
    // Outcome unknown, resolveStale decides once the deadline passes
    log.error(`mint attempt failed for ${claimed.id}`, { error: error })
  }
}

async function settle(db: Database, id: string, txHash: string, feePaid?: bigint) {
  assertOnrampTransition('mint_pending', 'minted')
  await db
    .update(onramps)
    .set({
      status: 'minted',
      txHash,
      lastError: null,
      // What this mint cost ACME. Left alone when a receipt did not carry it,
      // so an unrecorded cost stays distinguishable from a free one
      ...(feePaid === undefined ? {} : { networkFeePaid: feePaid.toString() }),
      updatedAt: new Date(),
    })
    .where(and(eq(onramps.id, id), eq(onramps.status, 'mint_pending')))
}

async function fail(db: Database, id: string, reason: string) {
  assertOnrampTransition('mint_pending', 'mint_failed')
  await db
    .update(onramps)
    .set({ status: 'mint_failed', lastError: reason, updatedAt: new Date() })
    .where(and(eq(onramps.id, id), eq(onramps.status, 'mint_pending')))
}

// A mint the indexer already observed for this intent
async function findMintedEvent(db: Database, intentId: string) {
  return db.query.tokenEvents.findFirst({
    columns: { txHash: true },
    where: and(eq(tokenEvents.intentId, intentId), eq(tokenEvents.kind, 'mint')),
  })
}

// Past validBefore a transaction can no longer be included, so a pending mint
// with no chain event provably never landed
export async function resolveStale(
  db: Database,
): Promise<{ recovered: number; retryable: number }> {
  const stale = await db
    .select({ id: onramps.id })
    .from(onramps)
    .where(and(eq(onramps.status, 'mint_pending'), lt(onramps.validBefore, new Date())))

  if (stale.length === 0) {
    return { recovered: 0, retryable: 0 }
  }

  const ids = stale.map((row) => row.id)

  // Anything the indexer saw did land, whatever we failed to record
  const landed = await db
    .select({ intentId: tokenEvents.intentId, txHash: tokenEvents.txHash })
    .from(tokenEvents)
    .where(and(inArray(tokenEvents.intentId, ids), eq(tokenEvents.kind, 'mint')))

  for (const row of landed) {
    if (row.intentId) {
      await settle(db, row.intentId, row.txHash)
    }
  }

  const landedIds = new Set(landed.map((row) => row.intentId))
  const missing = ids.filter((id) => !landedIds.has(id))

  for (const id of missing) {
    await fail(db, id, 'transaction expired without landing; will retry')
  }

  return { recovered: landed.length, retryable: missing.length }
}

// `created`, and only where the rail was never called. Past that the money may
// have been taken, so the row is owed a mint or an operator, never an expiry
const UNPAID_AFTER_MS = 15 * 60_000

export async function expireUnpaidOnramps(db: Database): Promise<number> {
  assertOnrampTransition('created', 'expired')
  const rows = await db
    .update(onramps)
    .set({ status: 'expired', updatedAt: new Date() })
    .where(
      and(
        eq(onramps.status, 'created'),
        isNull(onramps.chargeAttemptedAt),
        lt(onramps.createdAt, new Date(Date.now() - UNPAID_AFTER_MS)),
      ),
    )
    .returning({ id: onramps.id })
  return rows.length
}
