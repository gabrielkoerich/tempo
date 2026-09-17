import { type Database, offramps, onramps, reserveEntries, tokenEvents } from '@acme/db'
import { centsToTokenAmount, cents as toCents } from '@acme/shared/money'
import { and, eq, isNotNull, isNull, lt, ne, sql } from 'drizzle-orm'
import type { Address } from 'viem'
import { liabilities } from './queries.js'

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

export async function reconcile(
  db: Database,
  input: { issuerAddress: Address; chainSupply: bigint },
): Promise<Reconciliation> {
  const findings: Finding[] = []

  const [held, reserve] = await Promise.all([
    liabilities(db, input.issuerAddress),
    reserveCents(db),
  ])
  // Every customer claim, classified or not. The split is reporting; the
  // obligation is identical.
  const redeemable = held.retail + held.business + held.unverified

  // 1. Is every token a user could redeem actually backed by dollars we hold?
  const reserveInTokens = centsToTokenAmount(toCents(Number(reserve)))
  if (reserveInTokens < redeemable) {
    findings.push({
      kind: 'under_reserved',
      severity: 'critical',
      summary: 'Customers hold more AcmeUSD than the reserve covers. Stop issuing and investigate.',
      amount: (redeemable - reserveInTokens).toString(),
    })
  }

  // 2. Does our view of who holds what add up to what exists on chain? A
  //    mismatch means the indexer has drifted, so every figure above is suspect.
  if (held.total !== input.chainSupply) {
    findings.push({
      kind: 'supply_drift',
      severity: 'critical',
      summary: 'Indexed holdings do not match on-chain supply. Run `bun run replay`.',
      amount: (held.total - input.chainSupply).toString(),
    })
  }

  // 3. Supply that no settled onramp authorized. This is the check that would
  //    have caught a test fixture minting through a live worker.
  const [orphanMints] = await db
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
    )
  if (Number(orphanMints?.count ?? 0) > 0) {
    findings.push({
      kind: 'unauthorized_mint',
      severity: 'critical',
      summary: `${orphanMints?.count} mint(s) on chain with no matching onramp. Supply exists that nobody paid for.`,
      amount: orphanMints?.total ?? '0',
    })
  }

  // 4. The inverse: we believe we minted, but the chain does not show it
  const [phantom] = await db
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
    )
  if (Number(phantom?.count ?? 0) > 0) {
    findings.push({
      kind: 'unconfirmed_mint',
      severity: 'warning',
      summary: `${phantom?.count} onramp(s) marked minted with no mint indexed. The indexer may be behind.`,
    })
  }

  // 5. Dollars released without the tokens being burned would mean both
  //    exist at once, the failure the burn-before-payout ordering prevents.
  const [paidUnburned] = await db
    .select({ count: sql<string>`count(*)` })
    .from(offramps)
    .where(and(eq(offramps.status, 'payout_sent'), isNull(offramps.burnTxHash)))
  if (Number(paidUnburned?.count ?? 0) > 0) {
    findings.push({
      kind: 'payout_without_burn',
      severity: 'critical',
      summary: `${paidUnburned?.count} redemption(s) paid out with no burn recorded.`,
    })
  }

  // 6. Work the system has given up on. Not a discrepancy, but it will not
  //    resolve itself and a user is waiting.
  const [parked] = await db
    .select({ count: sql<string>`count(*)` })
    .from(onramps)
    .where(and(eq(onramps.status, 'mint_failed'), sql`${onramps.attempts} >= 5`))
  if (Number(parked?.count ?? 0) > 0) {
    findings.push({
      kind: 'exhausted_retries',
      severity: 'warning',
      summary: `${parked?.count} onramp(s) have exhausted their retries and need attention. The payment was taken.`,
    })
  }

  // 7. Redemptions whose tokens arrived but which have not progressed. The
  //    user's money has left their wallet, so this is not merely slow.
  const stuckSince = new Date(Date.now() - 10 * 60_000)
  const [stuck] = await db
    .select({ count: sql<string>`count(*)` })
    .from(offramps)
    .where(and(eq(offramps.status, 'transfer_detected'), lt(offramps.updatedAt, stuckSince)))
  if (Number(stuck?.count ?? 0) > 0) {
    findings.push({
      kind: 'stalled_redemption',
      severity: 'critical',
      summary: `${stuck?.count} redemption(s) received tokens over 10 minutes ago and have not been burned.`,
    })
  }

  // 8. Tokens that arrived at the treasury carrying a memo we issued, sent by
  //    a wallet that does not own that redemption. Nothing settles them, and a
  //    chain transfer cannot be reversed, so the money sits with us until a
  //    human decides whose it is and sends it back.
  const [misdirected] = await db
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
        eq(tokenEvents.toAddress, input.issuerAddress.toLowerCase()),
        ne(tokenEvents.fromAddress, offramps.senderAddress),
      ),
    )
  if (Number(misdirected?.count ?? 0) > 0) {
    findings.push({
      kind: 'misdirected_redemption',
      severity: 'critical',
      summary: `${misdirected?.count} transfer(s) funded a redemption from the wrong wallet. The tokens are held and must be returned by hand.`,
      amount: misdirected?.total ?? '0',
    })
  }

  // 9. Funded more than once by its own owner. Only the first arrival settles
  //    the intent, so the rest sit with us against nothing. Check 8 cannot see
  //    these, the sender is the right one.
  const [overfunded] = await db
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
        eq(tokenEvents.toAddress, input.issuerAddress.toLowerCase()),
        eq(tokenEvents.fromAddress, offramps.senderAddress),
        ne(tokenEvents.txHash, sql`coalesce(${offramps.depositTxHash}, '')`),
      ),
    )
    .where(isNotNull(offramps.depositTxHash))
  if (Number(overfunded?.count ?? 0) > 0) {
    findings.push({
      kind: 'overfunded_redemption',
      severity: 'critical',
      summary: `${overfunded?.count} extra transfer(s) funded a redemption that was already settled. The tokens are held and must be returned by hand.`,
      amount: overfunded?.total ?? '0',
    })
  }

  // 10. The rail was called and nothing came back. The row may have been
  //     charged, so it is neither safe to expire nor safe to retry without
  //     asking the provider what it did with that idempotency key.
  const [abandoned] = await db
    .select({ count: sql<string>`count(*)` })
    .from(onramps)
    .where(
      and(
        eq(onramps.status, 'created'),
        isNotNull(onramps.chargeAttemptedAt),
        lt(onramps.chargeAttemptedAt, new Date(Date.now() - 10 * 60_000)),
      ),
    )
  if (Number(abandoned?.count ?? 0) > 0) {
    findings.push({
      kind: 'charge_outcome_unknown',
      severity: 'critical',
      summary: `${abandoned?.count} payment(s) were attempted over 10 minutes ago and never resolved. Ask the provider whether they took the money.`,
    })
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
