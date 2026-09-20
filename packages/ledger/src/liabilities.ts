import { type Database, tokenEvents, users } from '@acme/db'
import { FEE_MANAGER, ZERO } from '@acme/shared/chain'
import { inArray, sql } from 'drizzle-orm'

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
