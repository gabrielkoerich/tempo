import { type Database, onramps, reserveEntries, users } from '@acme/db'
import { assertOnrampTransition } from '@acme/shared/intents'
import { centsToTokenAmount, cents as toCents } from '@acme/shared/money'
import { describeFailure, type Instrument, type RailId, railFor } from '@acme/shared/payments'
import { and, desc, eq, isNull } from 'drizzle-orm'
import { recentOnramp } from './duplicates.js'

// Guards against fat-fingered amounts in a demo; a real rail would tier this
const MIN_CENTS = 100
const MAX_CENTS = 10_000_00

export type CreateOnrampInput = {
  // Client-generated UUID. Reusing it makes a retry idempotent
  id: string
  userId: string
  amountCents: number
  method: RailId
  // Whatever the chosen rail asks for. The rail validates its own shape.
  instrument: Instrument
}

export type CreateOnrampResult =
  | { ok: true; onramp: typeof onramps.$inferSelect; replayed: boolean }
  | { ok: false; status: number; error: string }

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

// Start an onramp.
//
// A database transaction and a chain transaction cannot be committed together,
// so this does the half that must be durable first: record the intent, take the
// money, credit the reserve. Only then is a mint authorized, and the worker,
// which holds the only issuer key, performs it.
//
// The ordering is the safety property. `payment_authorized` is committed before
// any mint is attempted, so tokens can never exist before the dollars backing
// them. If this process dies at any point, the intent's state says exactly how
// far it got.
export async function createOnramp(
  db: Database,
  input: CreateOnrampInput,
): Promise<CreateOnrampResult> {
  if (!UUID_RE.test(input.id)) {
    return { ok: false, status: 400, error: 'id must be a UUID' }
  }
  if (!Number.isInteger(input.amountCents)) {
    return { ok: false, status: 400, error: 'amount must be whole cents' }
  }
  if (input.amountCents < MIN_CENTS) {
    return { ok: false, status: 400, error: 'Minimum is $1.00' }
  }
  if (input.amountCents > MAX_CENTS) {
    return { ok: false, status: 400, error: 'Maximum is $10,000.00' }
  }

  // Idempotency for a retried request: the same id returns the original intent
  // rather than charging and minting twice.
  const existing = await db.query.onramps.findFirst({ where: eq(onramps.id, input.id) })
  if (existing) {
    if (existing.userId !== input.userId) {
      return { ok: false, status: 403, error: 'not your onramp' }
    }
    return { ok: true, onramp: existing, replayed: true }
  }

  // A double click is not a retry. The page mints a fresh id per click, so the
  // check above sees two different intents for the same money and lets both
  // through. One of them is a charge nobody meant to make.
  const duplicate = await recentOnramp(db, {
    userId: input.userId,
    usdCents: input.amountCents,
  })
  if (duplicate) {
    return { ok: false, status: duplicate.status, error: duplicate.error }
  }

  const rail = railFor(input.method)
  if (!rail?.canCharge) {
    return { ok: false, status: 400, error: 'That payment method cannot be used to add money.' }
  }

  const amount = centsToTokenAmount(toCents(input.amountCents))

  const created = await db.transaction(async (tx) => {
    const [row] = await tx
      .insert(onramps)
      .values({
        id: input.id,
        userId: input.userId,
        usdCents: input.amountCents,
        amount: amount.toString(),
        method: input.method,
        status: 'created',
      })
      .onConflictDoNothing()
      .returning()
    return row
  })

  // Lost the insert race against a concurrent identical request: that request
  // owns the intent, so return its row instead of proceeding.
  if (!created) {
    const row = await db.query.onramps.findFirst({ where: eq(onramps.id, input.id) })
    if (!row) {
      return { ok: false, status: 500, error: 'could not create onramp' }
    }
    return { ok: true, onramp: row, replayed: true }
  }

  // Committed before the rail is called, which is the same rule every other
  // step here follows. A crash after this point leaves a row that may have been
  // charged, and one that must never be expired on the assumption it was not.
  await db.update(onramps).set({ chargeAttemptedAt: new Date() }).where(eq(onramps.id, input.id))

  // Settled here only because the rail is a stub. A real processor would
  // confirm out of band by webhook, and this line would authorize nothing
  const payment = rail.charge(input.instrument, input.id)

  // KYC arrives with the payment, which is the only point at which anyone has
  // verified who this is. Written once and never overwritten: a later provider
  // saying something different is a discrepancy to look at, not a silent
  // reclassification that moves money between liability buckets.
  if (payment.ok) {
    const [holder] = await db.select().from(users).where(eq(users.id, input.userId)).limit(1)
    if (holder && holder.accountType === null) {
      const customer = rail.identify(holder.address)
      await db
        .update(users)
        .set({ accountType: customer.type, displayName: customer.name })
        .where(and(eq(users.id, input.userId), isNull(users.accountType)))
    }
  }

  if (!payment.ok) {
    assertOnrampTransition('created', 'payment_failed')
    const [failed] = await db
      .update(onramps)
      .set({
        status: 'payment_failed',
        lastError: describeFailure(payment.reason),
        updatedAt: new Date(),
      })
      .where(and(eq(onramps.id, input.id), eq(onramps.status, 'created')))
      .returning()
    return {
      ok: false,
      // 422, not 402.
      //
      // 402 means "payment required to access this resource", which is what
      // x402 uses for a payment challenge, and the wallet SDK bundles a client
      // that intercepts it. A declined card came back as a challenge it could
      // not parse, so the user was shown "No method found for challenges" in
      // place of the reason their card failed.
      //
      // The request was well formed and the rail refused it, which is 422.
      status: 422,
      error: describeFailure(payment.reason),
      ...(failed ? {} : {}),
    }
  }

  // Payment settled, so the dollars exist and the reserve grows. Committed in
  // one transaction with the state change: a reserve credit without an
  // authorized intent, or the reverse, would put the books out of step.
  //
  // `reserve_entries.onramp_id` is uniquely indexed, so even a concurrent
  // duplicate cannot credit the reserve twice, the database refuses it rather
  // than relying on this code being careful.
  assertOnrampTransition('created', 'payment_authorized')
  const authorized = await db.transaction(async (tx) => {
    const [row] = await tx
      .update(onramps)
      .set({
        status: 'payment_authorized',
        paymentRef: payment.reference,
        updatedAt: new Date(),
      })
      .where(and(eq(onramps.id, input.id), eq(onramps.status, 'created')))
      .returning()

    if (!row) {
      return undefined
    }

    await tx
      .insert(reserveEntries)
      .values({
        deltaCents: input.amountCents,
        reason: 'onramp payment authorized',
        onrampId: input.id,
      })
      .onConflictDoNothing()

    return row
  })

  if (!authorized) {
    const row = await db.query.onramps.findFirst({ where: eq(onramps.id, input.id) })
    return row
      ? { ok: true, onramp: row, replayed: true }
      : { ok: false, status: 500, error: 'could not authorize onramp' }
  }

  return { ok: true, onramp: authorized, replayed: false }
}

export async function getOnramp(
  db: Database,
  id: string,
  userId: string,
): Promise<typeof onramps.$inferSelect | undefined> {
  const row = await db.query.onramps.findFirst({ where: eq(onramps.id, id) })
  if (!row || row.userId !== userId) {
    return undefined
  }
  return row
}

export async function listOnramps(
  db: Database,
  userId: string,
  limit = 20,
): Promise<(typeof onramps.$inferSelect)[]> {
  return db
    .select()
    .from(onramps)
    .where(eq(onramps.userId, userId))
    .orderBy(desc(onramps.createdAt))
    .limit(limit)
}
