import { type Database, offramps } from '@acme/db'
import { assertOfframpTransition } from '@acme/shared/intents'
import { encodeMemo, type MemoKeys } from '@acme/shared/memo'
import { deserializeAmount, tokenAmountToCents } from '@acme/shared/money'
import { describeFailure, type Instrument, payoutRail } from '@acme/shared/payments'
import { desc, eq } from 'drizzle-orm'
import type { Hex } from 'viem'
import { recentOfframp } from './duplicates.js'

// How long a user has to send their tokens before the quote lapses
const EXPIRY_MINUTES = 30

const MIN_UNITS = 1_000_000n // $1.00
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export type CreateOfframpInput = {
  // Client-generated UUID; reusing it makes a retry idempotent
  id: string
  userId: string
  // The wallet that must send the tokens. Pinned now, checked at settlement
  senderAddress: string
  // Where the dollars go. Tokenized here so the account number is never stored.
  bank: Instrument
  // Base units, as a string
  amount: string
}

export type CreateOfframpResult =
  | { ok: true; offramp: typeof offramps.$inferSelect; replayed: boolean }
  | { ok: false; status: number; error: string }

// Quote a redemption and wait for the tokens.
//
// Unlike the onramp, ACME cannot move first here: the user holds the tokens and
// only they can sign the transfer. So this records what we expect and hands
// back the address and memo to send to. Nothing is paid out until those tokens
// arrive *and* are burned, the memo is what ties the incoming transfer back to
// this intent.
export async function createOfframp(
  db: Database,
  input: CreateOfframpInput,
): Promise<CreateOfframpResult> {
  if (!UUID_RE.test(input.id)) {
    return { ok: false, status: 400, error: 'id must be a UUID' }
  }

  let amount: bigint
  try {
    amount = deserializeAmount(input.amount)
  } catch {
    return { ok: false, status: 400, error: 'invalid amount' }
  }
  if (amount < MIN_UNITS) {
    return { ok: false, status: 400, error: 'Minimum is $1.00' }
  }

  let usdCents: number
  try {
    // Sub-cent dust cannot be paid out over USD rails, so it is refused here
    // rather than silently rounded into a discrepancy between what the user
    // burned and what they were paid.
    usdCents = tokenAmountToCents(amount as never)
  } catch {
    return { ok: false, status: 400, error: 'Amount must be a whole number of cents' }
  }

  const existing = await db.query.offramps.findFirst({ where: eq(offramps.id, input.id) })
  if (existing) {
    if (existing.userId !== input.userId) {
      return { ok: false, status: 403, error: 'not your redemption' }
    }
    return { ok: true, offramp: existing, replayed: true }
  }

  // A double click is not a retry. The page mints a fresh id per click, so the
  // check above sees two different redemptions for the same tokens and lets
  // both through. The user then funds one of them for nothing.
  const duplicate = await recentOfframp(db, {
    userId: input.userId,
    amount: amount.toString(),
  })
  if (duplicate) {
    return { ok: false, status: duplicate.status, error: duplicate.error }
  }

  // Refuse before the user moves any tokens. A redemption with nowhere to pay
  // would burn their money and leave us holding dollars we cannot deliver.
  const destination = payoutRail.tokenize(input.bank)
  if (!destination.ok) {
    return { ok: false, status: 400, error: describeFailure(destination.reason) }
  }

  assertOfframpTransition('created', 'awaiting_transfer')
  const [row] = await db
    .insert(offramps)
    .values({
      id: input.id,
      userId: input.userId,
      senderAddress: input.senderAddress.toLowerCase(),
      payoutToken: destination.destination.token,
      payoutLast4: destination.destination.last4,
      amount: amount.toString(),
      usdCents,
      // Created and awaiting in one step: there is no work between them, and a
      // separate `created` row would only be a state nobody ever observes.
      status: 'awaiting_transfer',
      expiresAt: new Date(Date.now() + EXPIRY_MINUTES * 60_000),
    })
    .onConflictDoNothing()
    .returning()

  if (!row) {
    const raced = await db.query.offramps.findFirst({ where: eq(offramps.id, input.id) })
    return raced
      ? { ok: true, offramp: raced, replayed: true }
      : { ok: false, status: 500, error: 'could not create redemption' }
  }

  return { ok: true, offramp: row, replayed: false }
}

export async function getOfframp(
  db: Database,
  id: string,
  userId: string,
): Promise<typeof offramps.$inferSelect | undefined> {
  const row = await db.query.offramps.findFirst({ where: eq(offramps.id, id) })
  if (!row || row.userId !== userId) {
    return undefined
  }
  return row
}

export async function listOfframps(
  db: Database,
  userId: string,
  limit = 20,
): Promise<(typeof offramps.$inferSelect)[]> {
  return db
    .select()
    .from(offramps)
    .where(eq(offramps.userId, userId))
    .orderBy(desc(offramps.createdAt))
    .limit(limit)
}

// What the user must send, and the memo that identifies it as this intent.
//
// `from` is not advice. Tokens sent from any other wallet settle nothing, and a
// chain transfer cannot be undone, so the client shows it and refuses to sign
// with the wrong wallet rather than letting the user find out afterwards.
export function offrampInstructions(
  offramp: { id: string; senderAddress: string },
  issuerAddress: string,
  keys: MemoKeys,
): { to: string; from: string; memo: Hex } {
  return { to: issuerAddress, from: offramp.senderAddress, memo: encodeMemo(offramp.id, keys) }
}

// May this redemption be funded?
//
// A wallet broadcasts its own transfers, so the relay never sees one and cannot
// refuse it. The browser asks before it sends, and this is the answer. Once a
// deposit has arrived, funding again produces tokens at the issuer with no
// intent left to settle them, and a chain transfer cannot be undone.
export type FundRefusal = { error: string; status: 409 }

export function canFund(row: { depositTxHash: string | null; status: string }): FundRefusal | null {
  if (row.depositTxHash !== null) {
    return { error: 'This redemption has already been funded.', status: 409 }
  }
  if (row.status !== 'awaiting_transfer') {
    return { error: 'This redemption is no longer waiting for tokens.', status: 409 }
  }
  return null
}
