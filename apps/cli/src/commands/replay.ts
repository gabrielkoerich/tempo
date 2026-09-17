import { indexerCursor, tokenEvents } from '@acme/db'
import { CONFIRMATIONS } from '@acme/shared/chain'
import { requireToken } from '@acme/shared/deployment'
import type { Command } from 'commander'
import { eq, sql } from 'drizzle-orm'
import { type Address, formatUnits } from 'viem'
import { ingestRange } from '../../../worker/src/indexer.js'
import { type Context, createContext } from '../context.js'

export const replay = (program: Command): Command =>
  program
    .command('index:replay')
    .description('Re-index AcmeUSD movements from the chain')
    .option('--from <block>', 'First block, defaults to the token creation block')
    .option('--to <block>', 'Last block, defaults to the confirmed head')
    .option('--reset', 'Drop indexed events first, then re-index')
    .option('--check', 'Compare indexed supply against the chain, index nothing')
    .action(async (options: { from?: string; to?: string; reset?: boolean; check?: boolean }) => {
      const context = createContext()
      const client = context.reader()
      const token = requireToken(context.deployment)

      if (options.check) {
        const agrees = await check(context, token)
        await context.close()
        process.exitCode = agrees ? 0 : 1
        return
      }

      const head = await client.getBlockNumber()
      const target = options.to ? BigInt(options.to) : head - BigInt(CONFIRMATIONS)
      const from = options.from ? BigInt(options.from) : (context.deployment.fromBlock ?? 0n)

      console.log(`token ${token}`)
      console.log(`range ${from} .. ${target}  (${target - from + 1n} blocks)`)

      const before = await countEvents(context)

      if (options.reset) {
        // Derived state only, rebuilt from the chain by the replay below
        console.log('\nclearing indexed events and cursor…')
        await context.db.delete(tokenEvents)
        await context.db.delete(indexerCursor)
      }

      console.log('\nindexing…')
      let scanned = 0n
      const { events } = await ingestRange(
        context.db,
        client,
        token,
        context.memoKeys,
        from,
        target,
        (range) => {
          scanned += range.to - range.from + 1n
          if (range.events > 0) {
            console.log(`  blocks ${range.from}..${range.to}  ${range.events} event(s)`)
          }
        },
      )

      const after = await countEvents(context)
      console.log(`\nscanned ${scanned} blocks, decoded ${events} event(s)`)
      console.log(
        `rows: ${before} to ${after}${before === after && !options.reset ? ' (no duplicates)' : ''}`,
      )

      console.log('')
      const agrees = await check(context, token)

      const cursor = await context.db
        .select()
        .from(indexerCursor)
        .where(eq(indexerCursor.id, 'acme_usd'))
      if (cursor[0]) {
        console.log(`cursor at block ${cursor[0].lastBlock}`)
      }

      await context.close()
      process.exitCode = agrees ? 0 : 1
    })

async function countEvents(context: Context): Promise<number> {
  const result = await context.db.select({ n: sql<string>`count(*)` }).from(tokenEvents)
  return Number(result[0]?.n ?? 0)
}

// Supply is mints less burns, transfers and fees move tokens without changing
// how many exist
async function check(context: Context, token: Address): Promise<boolean> {
  const [indexed] = await context.db
    .select({
      total: sql<string>`coalesce(sum(
        case
          when ${tokenEvents.kind} = 'mint' then ${tokenEvents.amount}
          when ${tokenEvents.kind} = 'burn' then -${tokenEvents.amount}
          else 0
        end
      ), 0)`,
    })
    .from(tokenEvents)

  const metadata = await context.reader().token.getMetadata({ token })
  const indexedSupply = BigInt(indexed?.total ?? '0')
  const events = await countEvents(context)

  console.log(`events indexed   ${events}`)
  console.log(`supply (indexed) ${formatUnits(indexedSupply, 6)}`)
  console.log(`supply (chain)   ${formatUnits(metadata.totalSupply, 6)}`)

  const agrees = indexedSupply === metadata.totalSupply
  console.log(
    agrees ? 'agrees' : `DRIFT of ${formatUnits(indexedSupply - metadata.totalSupply, 6)}`,
  )
  return agrees
}
