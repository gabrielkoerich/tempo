import {
  type Database,
  offrampReturns,
  offramps,
  onramps,
  reserveEntries,
  tokenEvents,
} from '@acme/db'
import { centsToTokenAmount, cents as toCents } from '@acme/shared/money'
import { and, eq, isNotNull, isNull, lt, ne, sql } from 'drizzle-orm'
import type { Address } from 'viem'
import { liabilities } from './liabilities.js'

// Every defect so far kept the system working and silent, so these checks do
// not trust our own bookkeeping. They compare the chain against what we recorded.
export type Severity = 'critical' | 'warning'

export type Finding = {
  kind: string
  severity: Severity
  summary: string
  // Base units, where the finding has a size
  amount?: string
}

export type Reconciliation = {
  checkedAt: string
  ok: boolean
  findings: Finding[]
  reserveCents: string
  supply: string
  redeemable: string
}

// Reserve balance in cents, from the ledger
async function reserveCents(db: Database): Promise<bigint> {
  const [row] = await db
    .select({ total: sql<string>`coalesce(sum(${reserveEntries.deltaCents}), 0)` })
    .from(reserveEntries)
  return BigInt(row?.total ?? '0')
}

// One check, one finding, or nothing. Split out so each is independently
// readable and the runner below stays a list rather than a wall.
type Context = {
  db: Database
  issuerAddress: Address
  chainSupply: bigint
  held: Awaited<ReturnType<typeof liabilities>>
  reserveInTokens: bigint
  redeemable: bigint
}

type Check = (ctx: Context) => Promise<Finding | null>

// Counting queries all answer the same shape
async function countOf(
  rows: Promise<{ count: string; total?: string }[]>,
): Promise<{ count: number; total: string }> {
  const [row] = await rows
  return { count: Number(row?.count ?? 0), total: row?.total ?? '0' }
}

// Is every token a user could redeem actually backed by dollars we hold?
const underReserved: Check = async ({ reserveInTokens, redeemable }) =>
  reserveInTokens < redeemable
    ? {
        kind: 'under_reserved',
        severity: 'critical',
        summary:
          'Customers hold more AcmeUSD than the reserve covers. Stop issuing and investigate.',
        amount: (redeemable - reserveInTokens).toString(),
      }
    : null

// Does our view of who holds what add up to what exists on chain? A mismatch
// means the indexer has drifted, so every other figure is suspect.
const supplyDrift: Check = async ({ held, chainSupply }) =>
  held.total !== chainSupply
    ? {
        kind: 'supply_drift',
        severity: 'critical',
        summary: 'Indexed holdings do not match on-chain supply. Run `bun run replay`.',
        amount: (held.total - chainSupply).toString(),
      }
    : null

// Supply that no settled onramp authorized. This is the check that would have
// caught a test fixture minting through a live worker.
const unauthorizedMint: Check = async ({ db }) => {
  const { count, total } = await countOf(
    db
      .select({
        count: sql<string>`count(*)`,
        total: sql<string>`coalesce(sum(${tokenEvents.amount}), 0)`,
      })
      .from(tokenEvents)
      .where(
        and(
          eq(tokenEvents.kind, 'mint'),
          sql`(${tokenEvents.intentId} is null or not exists (
          select 1 from ${onramps} o where o.id = ${tokenEvents.intentId}
        ))`,
        ),
      ),
  )
  return count > 0
    ? {
        kind: 'unauthorized_mint',
        severity: 'critical',
        summary: `${count} mint(s) on chain with no matching onramp. Supply exists that nobody paid for.`,
        amount: total,
      }
    : null
}

// The inverse: we believe we minted, but the chain does not show it
const unconfirmedMint: Check = async ({ db }) => {
  const { count } = await countOf(
    db
      .select({ count: sql<string>`count(*)` })
      .from(onramps)
      .where(
        and(
          eq(onramps.status, 'minted'),
          sql`not exists (
          select 1 from ${tokenEvents} e
          where e.intent_id = ${onramps.id} and e.kind = 'mint'
        )`,
        ),
      ),
  )
  return count > 0
    ? {
        kind: 'unconfirmed_mint',
        severity: 'warning',
        summary: `${count} onramp(s) marked minted with no mint indexed. The indexer may be behind.`,
      }
    : null
}

// Dollars released without the tokens being burned would mean both exist at
// once, the failure the burn-before-payout ordering prevents.
const payoutWithoutBurn: Check = async ({ db }) => {
  const { count } = await countOf(
    db
      .select({ count: sql<string>`count(*)` })
      .from(offramps)
      .where(and(eq(offramps.status, 'payout_sent'), isNull(offramps.burnTxHash))),
  )
  return count > 0
    ? {
        kind: 'payout_without_burn',
        severity: 'critical',
        summary: `${count} redemption(s) paid out with no burn recorded.`,
      }
    : null
}

// Work the system has given up on. Not a discrepancy, but it will not resolve
// itself and a user is waiting.
const exhaustedRetries: Check = async ({ db }) => {
  const { count } = await countOf(
    db
      .select({ count: sql<string>`count(*)` })
      .from(onramps)
      .where(and(eq(onramps.status, 'mint_failed'), sql`${onramps.attempts} >= 5`)),
  )
  return count > 0
    ? {
        kind: 'exhausted_retries',
        severity: 'warning',
        summary: `${count} onramp(s) have exhausted their retries and need attention. The payment was taken.`,
      }
    : null
}

// Redemptions whose tokens arrived but which have not progressed. The user's
// money has left their wallet, so this is not merely slow.
const stalledRedemption: Check = async ({ db }) => {
  const stuckSince = new Date(Date.now() - 10 * 60_000)
  const { count } = await countOf(
    db
      .select({ count: sql<string>`count(*)` })
      .from(offramps)
      .where(and(eq(offramps.status, 'transfer_detected'), lt(offramps.updatedAt, stuckSince))),
  )
  return count > 0
    ? {
        kind: 'stalled_redemption',
        severity: 'critical',
        summary: `${count} redemption(s) received tokens over 10 minutes ago and have not been burned.`,
      }
    : null
}

// Tokens that arrived at the treasury carrying a memo we issued, sent by a
// wallet that does not own that redemption. Nothing settles them, and a chain
// transfer cannot be reversed, so the money sits with us until a human decides
// whose it is and sends it back.
const misdirectedRedemption: Check = async ({ db, issuerAddress }) => {
  const { count, total } = await countOf(
    db
      .select({
        count: sql<string>`count(*)`,
        total: sql<string>`coalesce(sum(${tokenEvents.amount}), 0)`,
      })
      .from(offramps)
      .innerJoin(
        tokenEvents,
        and(
          eq(tokenEvents.intentId, offramps.id),
          eq(tokenEvents.kind, 'transfer'),
          eq(tokenEvents.toAddress, issuerAddress.toLowerCase()),
          ne(tokenEvents.fromAddress, offramps.senderAddress),
        ),
      ),
  )
  return count > 0
    ? {
        kind: 'misdirected_redemption',
        severity: 'critical',
        summary: `${count} transfer(s) funded a redemption from the wrong wallet. The tokens are held and must be returned by hand.`,
        amount: total,
      }
    : null
}

// Funded more than once by its own owner. Only the first arrival settles the
// intent, so the rest sit with us against nothing. The check above cannot see
// these, the sender is the right one.
const overfundedRedemption: Check = async ({ db, issuerAddress }) => {
  const { count, total } = await countOf(
    db
      .select({
        count: sql<string>`count(*)`,
        total: sql<string>`coalesce(sum(${tokenEvents.amount}), 0)`,
      })
      .from(offramps)
      .innerJoin(
        tokenEvents,
        and(
          eq(tokenEvents.intentId, offramps.id),
          eq(tokenEvents.kind, 'transfer'),
          eq(tokenEvents.toAddress, issuerAddress.toLowerCase()),
          eq(tokenEvents.fromAddress, offramps.senderAddress),
          ne(tokenEvents.txHash, sql`coalesce(${offramps.depositTxHash}, '')`),
        ),
      )
      .where(
        and(
          isNotNull(offramps.depositTxHash),
          // An arrival that has been sent back is settled, not outstanding.
          // Without this the finding survives the fix and every deploy after it
          // reports a discrepancy that no longer exists.
          sql`not exists (
            select 1 from ${offrampReturns} r where r.deposit_tx_hash = ${tokenEvents.txHash}
          )`,
        ),
      ),
  )
  return count > 0
    ? {
        kind: 'overfunded_redemption',
        severity: 'critical',
        summary: `${count} extra transfer(s) funded a redemption that was already settled. The tokens are held and must be returned by hand.`,
        amount: total,
      }
    : null
}

// The rail was called and nothing came back. The row may have been charged, so
// it is neither safe to expire nor safe to retry without asking the provider
// what it did with that idempotency key.
const chargeOutcomeUnknown: Check = async ({ db }) => {
  const { count } = await countOf(
    db
      .select({ count: sql<string>`count(*)` })
      .from(onramps)
      .where(
        and(
          eq(onramps.status, 'created'),
          isNotNull(onramps.chargeAttemptedAt),
          lt(onramps.chargeAttemptedAt, new Date(Date.now() - 10 * 60_000)),
        ),
      ),
  )
  return count > 0
    ? {
        kind: 'charge_outcome_unknown',
        severity: 'critical',
        summary: `${count} payment(s) were attempted over 10 minutes ago and never resolved. Ask the provider whether they took the money.`,
      }
    : null
}

// Order is the order they are reported in
const CHECKS: readonly Check[] = [
  underReserved,
  supplyDrift,
  unauthorizedMint,
  unconfirmedMint,
  payoutWithoutBurn,
  exhaustedRetries,
  stalledRedemption,
  misdirectedRedemption,
  overfundedRedemption,
  chargeOutcomeUnknown,
]

export async function reconcile(
  db: Database,
  input: { issuerAddress: Address; chainSupply: bigint },
): Promise<Reconciliation> {
  const [held, reserve] = await Promise.all([
    liabilities(db, input.issuerAddress),
    reserveCents(db),
  ])

  // Every customer claim, classified or not. The split is reporting; the
  // obligation is identical.
  const redeemable = held.retail + held.business + held.unverified

  const ctx: Context = {
    db,
    issuerAddress: input.issuerAddress,
    chainSupply: input.chainSupply,
    held,
    reserveInTokens: centsToTokenAmount(toCents(Number(reserve))),
    redeemable,
  }

  const findings: Finding[] = []
  for (const check of CHECKS) {
    const finding = await check(ctx)
    if (finding) {
      findings.push(finding)
    }
  }

  return {
    checkedAt: new Date().toISOString(),
    ok: findings.length === 0,
    findings,
    reserveCents: reserve.toString(),
    supply: input.chainSupply.toString(),
    redeemable: redeemable.toString(),
  }
}
