import { type Database, offramps, reserveEntries, tokenEvents } from '@acme/db'
import { TX_VALIDITY_SECONDS } from '@acme/shared/chain'
import { assertOfframpTransition } from '@acme/shared/intents'
import { createLogger } from '@acme/shared/log'
import { encodeMemo, type MemoKeys } from '@acme/shared/memo'
import { tokenAmountToCents } from '@acme/shared/money'
import { payoutRail } from '@acme/shared/payments'
import { and, eq, inArray, lt, ne, sql } from 'drizzle-orm'
import type { Address } from 'viem'

const log = createLogger('worker')

// Same reasoning as the minter, cap retries and back off between them
const MAX_ATTEMPTS = 5
const RETRY_BACKOFF_SECONDS = 30

export type Burner = {
  burnWithMemo: (args: {
    token: Address
    amount: bigint
    memo: `0x${string}`
    validBefore: number
    // What the network charged us to burn, in pathUSD base units
  }) => Promise<{
    transactionHash: string
    status: 'success' | 'reverted'
    feePaid?: bigint | undefined
  }>
}

// Tokens are burned before dollars leave, so a crash between the two leaves
// the intent in `burned` and the payout step picks it up
export async function processOfframps(
  db: Database,
  burner: Burner,
  token: Address,
  issuer: Address,
  keys: MemoKeys,
  limit = 5,
  // Told about a payout, which the indexer cannot announce: the burn moves from
  // the issuer to the zero address and names the user nowhere
  onPaid?: (senderAddress: string) => Promise<void>,
): Promise<{ detected: number; burned: number; paid: number }> {
  const detected = await detectTransfers(db, issuer)
  let burned = 0
  let paid = 0

  for (let i = 0; i < limit; i++) {
    const claimed = await claimForBurn(db)
    if (!claimed) {
      break
    }
    if (await burnFor(db, burner, token, claimed, keys)) {
      burned++
    }
  }

  paid = await payOut(db, onPaid)
  return { detected, burned, paid }
}

// We record what actually arrived, since we can only burn what the user sent
async function detectTransfers(db: Database, issuer: Address): Promise<number> {
  // A transfer only settles a redemption if it came from the wallet that asked for it.
  // Matching on the memo alone would let anyone who learns it fund someone else's redemption, and the payout would go to the intent's owner rather than whoever actually sent the tokens.
  // The comparison is against the address pinned when the intent was quoted, not the owner's current one, so a later address change cannot settle an older intent.
  const arrivals = await db
    .select({
      intentId: offramps.id,
      txHash: tokenEvents.txHash,
      amount: tokenEvents.amount,
    })
    .from(offramps)
    .innerJoin(
      tokenEvents,
      and(
        eq(tokenEvents.intentId, offramps.id),
        eq(tokenEvents.kind, 'transfer'),
        eq(tokenEvents.toAddress, issuer.toLowerCase()),
        eq(tokenEvents.fromAddress, offramps.senderAddress),
      ),
    )
    .where(eq(offramps.status, 'awaiting_transfer'))

  let count = 0
  for (const arrival of arrivals) {
    assertOfframpTransition('awaiting_transfer', 'transfer_detected')
    const [updated] = await db
      .update(offramps)
      .set({
        status: 'transfer_detected',
        depositTxHash: arrival.txHash,
        receivedAmount: arrival.amount,
        updatedAt: new Date(),
      })
      .where(and(eq(offramps.id, arrival.intentId), eq(offramps.status, 'awaiting_transfer')))
      .returning()
    if (updated) {
      count++
    }
  }
  return count
}

// A transfer carrying a redemption memo from some other wallet. Nothing is
// burned or paid out for it, and it is surfaced rather than ignored, because
// the tokens really did arrive and somebody has to decide what happens to them.
export async function mismatchedSenders(
  db: Database,
  issuer: Address,
): Promise<{ intentId: string; from: string; txHash: string; amount: string }[]> {
  return db
    .select({
      intentId: offramps.id,
      from: tokenEvents.fromAddress,
      txHash: tokenEvents.txHash,
      amount: tokenEvents.amount,
    })
    .from(offramps)
    .innerJoin(
      tokenEvents,
      and(
        eq(tokenEvents.intentId, offramps.id),
        eq(tokenEvents.kind, 'transfer'),
        eq(tokenEvents.toAddress, issuer.toLowerCase()),
        ne(tokenEvents.fromAddress, offramps.senderAddress),
      ),
    )
}

type ClaimedBurn = { id: string; amount: bigint; validBefore: Date }

async function claimForBurn(db: Database): Promise<ClaimedBurn | undefined> {
  return db.transaction(async (tx) => {
    const rows = await tx.execute(sql`
      select id, coalesce(received_amount, amount) as amount
      from ${offramps}
      where (
        status = 'transfer_detected'
        or (
          status = 'burn_failed'
          and attempts < ${MAX_ATTEMPTS}
          and updated_at < now() - make_interval(secs => ${RETRY_BACKOFF_SECONDS})
        )
      )
      order by created_at
      limit 1
      for update skip locked
    `)

    const row = (rows as unknown as { id: string; amount: string }[])[0]
    if (!row) {
      return undefined
    }

    const validBefore = new Date(Date.now() + TX_VALIDITY_SECONDS * 1000)
    assertOfframpTransition('transfer_detected', 'burn_pending')
    await tx
      .update(offramps)
      .set({
        status: 'burn_pending',
        validBefore,
        attempts: sql`${offramps.attempts} + 1`,
        updatedAt: new Date(),
      })
      .where(eq(offramps.id, row.id))

    return { id: row.id, amount: BigInt(row.amount), validBefore }
  })
}

async function burnFor(
  db: Database,
  burner: Burner,
  token: Address,
  claimed: ClaimedBurn,
  keys: MemoKeys,
): Promise<boolean> {
  // Check the chain, not our own record of what we think we did
  const already = await findBurnEvent(db, claimed.id)
  if (already) {
    await settleBurn(db, claimed.id, already.txHash)
    return true
  }

  try {
    const receipt = await burner.burnWithMemo({
      token,
      amount: claimed.amount,
      memo: encodeMemo(claimed.id, keys),
      validBefore: Math.floor(claimed.validBefore.getTime() / 1000),
    })

    if (receipt.status !== 'success') {
      await failBurn(db, claimed.id, `burn reverted (${receipt.transactionHash})`)
      return false
    }

    await settleBurn(db, claimed.id, receipt.transactionHash, receipt.feePaid)
    return true
  } catch (error) {
    // Outcome unknown, the issuer still holds the tokens so nothing is lost
    log.error(`burn attempt failed for ${claimed.id}`, { error: error })
    return false
  }
}

async function settleBurn(db: Database, id: string, txHash: string, feePaid?: bigint) {
  assertOfframpTransition('burn_pending', 'burned')
  await db
    .update(offramps)
    .set({
      status: 'burned',
      burnTxHash: txHash,
      lastError: null,
      ...(feePaid === undefined ? {} : { networkFeePaid: feePaid.toString() }),
      updatedAt: new Date(),
    })
    .where(and(eq(offramps.id, id), eq(offramps.status, 'burn_pending')))
}

async function failBurn(db: Database, id: string, reason: string) {
  assertOfframpTransition('burn_pending', 'burn_failed')
  await db
    .update(offramps)
    .set({ status: 'burn_failed', lastError: reason, updatedAt: new Date() })
    .where(and(eq(offramps.id, id), eq(offramps.status, 'burn_pending')))
}

async function findBurnEvent(db: Database, intentId: string) {
  return db.query.tokenEvents.findFirst({
    columns: { txHash: true },
    where: and(eq(tokenEvents.intentId, intentId), eq(tokenEvents.kind, 'burn')),
  })
}

// Reached only from `burned`, and a unique index stops a repeat debiting twice
async function payOut(
  db: Database,
  onPaid?: (senderAddress: string) => Promise<void>,
): Promise<number> {
  const ready = await db.select().from(offramps).where(eq(offramps.status, 'burned'))
  let paid = 0

  for (const row of ready) {
    // Pay for what arrived, never for what was quoted. The quote is what the
    // user asked for; `received_amount` is what the chain says they sent, and
    // the two can differ. Paying the quote would let someone request $100,
    // send one token, and be paid for the request.
    const settled = row.receivedAmount ?? row.amount
    const received = BigInt(settled)

    if (received <= 0n) {
      log.error(`offramp ${row.id} burned nothing, refusing to pay out`)
      continue
    }

    // Sub-cent dust cannot be settled over dollar rails. Rounding down leaves
    // the reserve fractionally over-covered, which is the safe direction.
    const cents = tokenAmountToCents(received as never, 'down')
    if (cents <= 0) {
      log.error(`offramp ${row.id} is worth less than a cent, refusing to pay out`)
      continue
    }

    // Send the money before recording that we did. A payout we recorded but
    // never sent leaves the user burned and unpaid, with the reserve debited as
    // if they had been made whole.
    if (!row.payoutToken) {
      log.error(`offramp ${row.id} has no payout destination, refusing to pay out`)
      continue
    }
    const sent = payoutRail.payout(
      { token: row.payoutToken, last4: row.payoutLast4 ?? '' },
      cents,
      row.id,
    )
    if (!sent.ok) {
      log.error(`offramp ${row.id} payout rejected: ${sent.reason}`)
      continue
    }

    assertOfframpTransition('burned', 'payout_sent')
    const done = await db.transaction(async (tx) => {
      const [updated] = await tx
        .update(offramps)
        .set({
          status: 'payout_sent',
          usdCents: cents,
          payoutRef: sent.reference,
          updatedAt: new Date(),
        })
        .where(and(eq(offramps.id, row.id), eq(offramps.status, 'burned')))
        .returning()

      if (!updated) {
        return false
      }

      await tx
        .insert(reserveEntries)
        .values({
          deltaCents: -cents,
          reason: 'offramp payout',
          offrampId: row.id,
        })
        .onConflictDoNothing()

      return true
    })
    if (done) {
      paid++
      // Never fatal. A browser that misses this refetches on its own timer.
      await onPaid?.(row.senderAddress).catch(() => {})
    }
  }
  return paid
}

// Past validBefore the outcome is decided, same as the onramp
export async function resolveStaleBurns(
  db: Database,
): Promise<{ recovered: number; retryable: number }> {
  const stale = await db
    .select({ id: offramps.id })
    .from(offramps)
    .where(and(eq(offramps.status, 'burn_pending'), lt(offramps.validBefore, new Date())))

  if (stale.length === 0) {
    return { recovered: 0, retryable: 0 }
  }

  const ids = stale.map((row) => row.id)
  const landed = await db
    .select({ intentId: tokenEvents.intentId, txHash: tokenEvents.txHash })
    .from(tokenEvents)
    .where(and(inArray(tokenEvents.intentId, ids), eq(tokenEvents.kind, 'burn')))

  for (const row of landed) {
    if (row.intentId) {
      await settleBurn(db, row.intentId, row.txHash)
    }
  }

  const landedIds = new Set(landed.map((row) => row.intentId))
  const missing = ids.filter((id) => !landedIds.has(id))
  for (const id of missing) {
    await failBurn(db, id, 'burn expired without landing; will retry')
  }

  return { recovered: landed.length, retryable: missing.length }
}

// Lapse quotes whose tokens never arrived, nothing was taken
export async function expireOfframps(db: Database): Promise<number> {
  assertOfframpTransition('awaiting_transfer', 'expired')
  const rows = await db
    .update(offramps)
    .set({ status: 'expired', updatedAt: new Date() })
    .where(and(eq(offramps.status, 'awaiting_transfer'), lt(offramps.expiresAt, new Date())))
    .returning({ id: offramps.id })
  return rows.length
}
