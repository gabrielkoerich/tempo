import type { Database } from '@acme/db'
import { tokenEvents, users } from '@acme/db'
import { FEE_MANAGER, ZERO } from '@acme/shared/chain'
import { and, desc, eq, or, sql } from 'drizzle-orm'

// Balances are derived from indexed `Transfer` events rather than read from the
// chain per request. Mints arrive from the zero address and burns go to it, so
// summing signed movement over one address yields its balance without special
// cases, and the browser never needs an RPC call to see its money.
export async function balanceOf(db: Database, address: string): Promise<bigint> {
  const lower = address.toLowerCase()

  // Both legs apply to a self transfer, so it nets to zero
  const credited = sql`case when ${tokenEvents.toAddress} = ${lower} then ${tokenEvents.amount} else 0 end`
  const debited = sql`case when ${tokenEvents.fromAddress} = ${lower} then ${tokenEvents.amount} else 0 end`

  const rows = await db
    .select({ balance: sql<string>`coalesce(sum(${credited} - ${debited}), 0)` })
    .from(tokenEvents)
    .where(or(eq(tokenEvents.toAddress, lower), eq(tokenEvents.fromAddress, lower)))
  return BigInt(rows[0]?.balance ?? '0')
}

export type ActivityRow = {
  txHash: string
  logIndex: number
  blockNumber: string
  blockTime: Date
  // 'redemption' is derived: returning the intent id named a ledger row to
  // anyone who could read the response
  kind: 'transfer' | 'mint' | 'burn' | 'fee' | 'redemption'
  direction: 'in' | 'out' | 'self'
  counterparty: string
  amount: string
}

// One account's movements, newest first
// The sort key, not an offset. The list grows at the head, so an offset would
// repeat a row and skip the one it displaced
export type ActivityCursor = { blockNumber: bigint; logIndex: number }

export function parseActivityCursor(raw: string | undefined): ActivityCursor | undefined {
  if (!raw) {
    return undefined
  }
  // Matched whole, so a third field is refused rather than dropped
  const match = /^(\d+):(\d+)$/.exec(raw)
  if (!match) {
    return undefined
  }
  const [, block, log] = match as unknown as [string, string, string]
  return { blockNumber: BigInt(block), logIndex: Number(log) }
}

export function formatActivityCursor(row: ActivityRow): string {
  return `${row.blockNumber}:${row.logIndex}`
}

export async function activityFor(
  db: Database,
  address: string,
  limit = 50,
  before?: ActivityCursor,
): Promise<ActivityRow[]> {
  const lower = address.toLowerCase()
  const rows = await db
    .select()
    .from(tokenEvents)
    .where(
      and(
        or(eq(tokenEvents.toAddress, lower), eq(tokenEvents.fromAddress, lower)),
        before
          ? sql`(${tokenEvents.blockNumber}, ${tokenEvents.logIndex}) < (${before.blockNumber}, ${before.logIndex})`
          : undefined,
      ),
    )
    .orderBy(desc(tokenEvents.blockNumber), desc(tokenEvents.logIndex))
    .limit(limit)

  return rows.map((row) => {
    // A transfer to yourself is both, and reading it as incoming showed money
    // arriving when nothing moved
    const incoming = row.toAddress === lower
    const outgoing = row.fromAddress === lower
    return {
      txHash: row.txHash,
      logIndex: row.logIndex,
      blockNumber: row.blockNumber.toString(),
      blockTime: row.blockTime,
      kind: row.kind === 'transfer' && row.intentId ? 'redemption' : row.kind,
      direction: incoming && outgoing ? 'self' : incoming ? 'in' : 'out',
      counterparty: incoming ? row.fromAddress : row.toAddress,
      amount: row.amount,
    }
  })
}

export type UnattributedHolder = {
  address: string
  balance: string
  firstSeen: Date | null
  lastSeen: Date | null
  transfers: number
}

// The addresses behind the `unattributed` bucket.
//
// A total tells an admin that tokens are held outside our flows. It does not
// tell them by whom, how much each, or whether it is one stranger or fifty. The
// bucket is the number on the page; this is what you click through to.
export async function unattributedHolders(
  db: Database,
  issuerAddress: string,
  limit = 100,
): Promise<UnattributedHolder[]> {
  const known = await db.select({ address: users.address }).from(users)
  const excluded = [
    ZERO,
    FEE_MANAGER.toLowerCase(),
    issuerAddress.toLowerCase(),
    ...known.map((row) => row.address.toLowerCase()),
  ]

  return db
    .select({
      address: sql<string>`addr`,
      balance: sql<string>`balance`,
      firstSeen: sql<Date | null>`first_seen`,
      lastSeen: sql<Date | null>`last_seen`,
      transfers: sql<number>`transfers::int`,
    })
    .from(
      sql`(
        select addr,
               sum(delta) as balance,
               min(seen) as first_seen,
               max(seen) as last_seen,
               count(*) as transfers
        from (
          select ${tokenEvents.toAddress} as addr,
                 ${tokenEvents.amount}::numeric as delta,
                 ${tokenEvents.blockTime} as seen
            from ${tokenEvents}
          union all
          select ${tokenEvents.fromAddress} as addr,
                 -${tokenEvents.amount}::numeric as delta,
                 ${tokenEvents.blockTime} as seen
            from ${tokenEvents}
        ) movements
        where addr <> all(${excluded})
        group by addr
        having sum(delta) > 0
        order by sum(delta) desc
        limit ${limit}
      ) holders`,
    )
}

export async function userByAddress(
  db: Database,
  address: string,
): Promise<typeof users.$inferSelect | undefined> {
  return db.query.users.findFirst({ where: eq(users.address, address.toLowerCase()) })
}

export { ZERO as ZERO_ADDRESS }
