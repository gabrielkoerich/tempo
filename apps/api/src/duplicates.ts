import { type Database, offramps, onramps } from '@acme/db'
import { and, eq, gt, sql } from 'drizzle-orm'

// A second submission of the same thing, seconds apart.
//
// Intents are idempotent on an id the client generates, which catches a retry
// of one request. It does not catch two requests: the page mints a fresh id per
// click, so a double click creates two intents for the same money. One of them
// is a charge nobody meant to make.
//
// Short on purpose. Wanting to cash out 25 twice in a minute is ordinary; twice
// in the same breath is a slip.
export const DUPLICATE_WINDOW_MS = 10_000

export type Duplicate = { error: string; status: 409 }

// States a duplicate would be racing. A finished intent is not one.
const OPEN_ONRAMPS = ['created', 'payment_authorized', 'mint_pending'] as const
const OPEN_OFFRAMPS = ['created', 'awaiting_transfer', 'transfer_detected', 'burn_pending'] as const

export async function recentOnramp(
  db: Database,
  input: { userId: string; usdCents: number; now?: Date },
): Promise<Duplicate | null> {
  const since = new Date((input.now?.getTime() ?? Date.now()) - DUPLICATE_WINDOW_MS)
  const [row] = await db
    .select({ id: onramps.id })
    .from(onramps)
    .where(
      and(
        eq(onramps.userId, input.userId),
        eq(onramps.usdCents, input.usdCents),
        gt(onramps.createdAt, since),
        sql`${onramps.status} in ${OPEN_ONRAMPS}`,
      ),
    )
    .limit(1)

  return row
    ? { error: 'You just started one of these. Give it a moment before trying again.', status: 409 }
    : null
}

export async function recentOfframp(
  db: Database,
  input: { userId: string; amount: string; now?: Date },
): Promise<Duplicate | null> {
  const since = new Date((input.now?.getTime() ?? Date.now()) - DUPLICATE_WINDOW_MS)
  const [row] = await db
    .select({ id: offramps.id })
    .from(offramps)
    .where(
      and(
        eq(offramps.userId, input.userId),
        eq(offramps.amount, input.amount),
        gt(offramps.createdAt, since),
        sql`${offramps.status} in ${OPEN_OFFRAMPS}`,
      ),
    )
    .limit(1)

  return row
    ? { error: 'You just started one of these. Give it a moment before trying again.', status: 409 }
    : null
}
