import type { Database } from '@acme/db'
import { tokenEvents, users } from '@acme/db'
import { FEE_MANAGER } from '@acme/shared/chain'
import { and, desc, eq, inArray, or, sql } from 'drizzle-orm'

const ZERO = '0x0000000000000000000000000000000000000000'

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

export type Liabilities = {
  // AcmeUSD held by retail wallets. Redeemable
  retail: bigint
  // AcmeUSD held by business wallets. Redeemable
  business: bigint
  // Fees collected by the protocol. ACME revenue, not a user claim
  feeManager: bigint
  // Redemptions received but not yet burned. Transient
  issuer: bigint
  // Our users, held before any provider has classified them. Redeemable, and
  // owed exactly as much as the two buckets above: the split says who holds it,
  // not whether we owe it.
  unverified: bigint
  // Anything held by an address we do not know about
  unattributed: bigint
  // Sum of every balance, which must equal on-chain totalSupply
  total: bigint
}

// Who holds the outstanding supply.
//
// Every AcmeUSD is a claim on ACME, but not every holder is a user: fees sit
// with the Fee Manager and are revenue, and redeemed tokens rest briefly with
// the issuer before being burned. Splitting them keeps "what we owe users" from
// being overstated. The buckets must sum to totalSupply; the admin page asserts
// that rather than trusting it.
export async function liabilities(db: Database, issuerAddress: string): Promise<Liabilities> {
  const rows = await db
    .select({
      address: sql<string>`addr`,
      balance: sql<string>`balance`,
    })
    .from(
      sql`(
        select addr, sum(delta) as balance from (
          select ${tokenEvents.toAddress} as addr, ${tokenEvents.amount}::numeric as delta
            from ${tokenEvents}
          union all
          select ${tokenEvents.fromAddress} as addr, -${tokenEvents.amount}::numeric as delta
            from ${tokenEvents}
        ) movements
        where addr <> ${ZERO}
        group by addr
        having sum(delta) <> 0
      ) holders`,
    )

  const holders = new Map(rows.map((row) => [row.address.toLowerCase(), BigInt(row.balance)]))

  const knownUsers = await db
    .select({ address: users.address, accountType: users.accountType })
    .from(users)
    .where(inArray(users.address, [...holders.keys()]))
  // Keyed on every known user, value possibly null, so "ours but unclassified"
  // is distinguishable from "not ours" by presence rather than by value
  const userType = new Map(knownUsers.map((row) => [row.address.toLowerCase(), row.accountType]))

  const result: Liabilities = {
    retail: 0n,
    business: 0n,
    unverified: 0n,
    feeManager: 0n,
    issuer: 0n,
    unattributed: 0n,
    total: 0n,
  }

  const feeManager = FEE_MANAGER.toLowerCase()
  const issuer = issuerAddress.toLowerCase()

  for (const [address, balance] of holders) {
    result.total += balance
    if (address === feeManager) {
      result.feeManager += balance
    } else if (address === issuer) {
      result.issuer += balance
    } else {
      const known = userType.has(address)
      const type = userType.get(address)
      if (type === 'retail') {
        result.retail += balance
      } else if (type === 'business') {
        result.business += balance
      } else if (known) {
        // Ours, but no provider has told us which kind yet. Distinct from an
        // address we have never seen: this is a claim we owe.
        result.unverified += balance
      }
      // A holder we have no record of. Surfaced rather than folded into a user
      // bucket, because it means someone moved tokens outside our flows.
      else {
        result.unattributed += balance
      }
    }
  }

  return result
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
