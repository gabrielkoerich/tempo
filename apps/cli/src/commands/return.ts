import { offrampReturns, offramps, tokenEvents } from '@acme/db'
import { requireToken } from '@acme/shared/deployment'
import type { Command } from 'commander'
import { and, eq, isNotNull, ne, sql } from 'drizzle-orm'
import { type Context, createContext, step, usd } from '../context.js'

// Sending back tokens that funded a redemption twice.
//
// The owner is not in question: the check matches arrivals whose sender is the
// wallet that owns the intent, so the surplus goes back where it came from. The
// transfer is recorded against the arrival, because that is what the reconciler
// counts, and without the record the finding survives the fix.
type Surplus = {
  offrampId: string
  depositTxHash: string
  toAddress: string
  amount: bigint
}

export async function outstandingSurplus(context: Context): Promise<Surplus[]> {
  const rows = await context.db
    .select({
      offrampId: offramps.id,
      depositTxHash: tokenEvents.txHash,
      toAddress: offramps.senderAddress,
      amount: tokenEvents.amount,
    })
    .from(offramps)
    .innerJoin(
      tokenEvents,
      and(
        eq(tokenEvents.intentId, offramps.id),
        eq(tokenEvents.kind, 'transfer'),
        eq(tokenEvents.fromAddress, offramps.senderAddress),
        ne(tokenEvents.txHash, sql`coalesce(${offramps.depositTxHash}, '')`),
      ),
    )
    .where(
      and(
        isNotNull(offramps.depositTxHash),
        sql`not exists (
          select 1 from ${offrampReturns} r where r.deposit_tx_hash = ${tokenEvents.txHash}
        )`,
      ),
    )

  return rows.map((row) => ({ ...row, amount: BigInt(row.amount) }))
}

export const returnSurplus = (program: Command): Command =>
  program
    .command('admin:return')
    .description('Send back tokens that funded a redemption twice')
    .option('--confirm', 'Actually send. Without this it only reports')
    .action(async (options: { confirm?: boolean }) => {
      const context = createContext()
      const token = requireToken(context.deployment)

      const outstanding = await outstandingSurplus(context)
      if (outstanding.length === 0) {
        console.log('nothing to return')
        await context.close()
        return
      }

      for (const surplus of outstanding) {
        console.log(
          `\n  ${usd(surplus.amount)} AcmeUSD to ${surplus.toAddress}` +
            `\n    redemption ${surplus.offrampId}` +
            `\n    arrived in ${surplus.depositTxHash}`,
        )
      }

      if (!options.confirm) {
        console.log('\nNothing sent. Re-run with --confirm to send these back.')
        await context.close()
        return
      }

      const issuer = context.signer('issuer')
      for (const surplus of outstanding) {
        step(`returning ${usd(surplus.amount)} to ${surplus.toAddress}`)
        const result = await issuer.token.transferSync({
          token,
          to: surplus.toAddress as `0x${string}`,
          amount: surplus.amount,
        })
        const hash = result.receipt.transactionHash
        if (result.receipt.status !== 'success') {
          throw new Error(`return reverted: ${hash}`)
        }

        // Recorded before the next one is attempted, so a crash here cannot
        // lead to sending the same surplus back twice
        await context.db.insert(offrampReturns).values({
          depositTxHash: surplus.depositTxHash,
          offrampId: surplus.offrampId,
          toAddress: surplus.toAddress,
          amount: surplus.amount.toString(),
          returnTxHash: hash,
        })
        console.log(`  sent in ${hash}`)
      }

      await context.close()
    })
