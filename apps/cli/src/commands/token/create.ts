import { PATH_USD } from '@acme/shared/chain'
import type { Command } from 'commander'
import { type Address, formatUnits, type Hex, isHex } from 'viem'
import { createContext } from '../../context.js'

export const tokenCreate = (program: Command): Command =>
  program
    .command('token:create')
    .description('Create the AcmeUSD stablecoin')
    .option('--name <name>', 'Token name', 'Acme USD')
    .option('--symbol <symbol>', 'Token symbol', 'AcmeUSD')
    .option('--salt <hex>', 'Deterministic salt, for a reproducible address')
    .option('--quote-token <address>', 'Quote token, defaults to pathUSD')
    .option('--dry-run', 'Show what would happen without sending a transaction')
    .action(
      async (options: {
        name: string
        symbol: string
        salt?: string
        quoteToken?: string
        dryRun?: boolean
      }) => {
        const context = createContext()
        const admin = context.account('admin')
        const client = context.signer('admin')

        if (options.salt && !isHex(options.salt)) {
          throw new Error(`--salt must be hex, got ${options.salt}`)
        }

        // pathUSD places AcmeUSD in the quote-token tree, so there is one route
        // to any other USD stablecoin. It also gives fee conversion a two-hop
        // fallback when a direct pool is dry. Changing it later is a staged,
        // two-phase operation, so it is stated rather than left to the default.
        const quoteToken = (options.quoteToken as Address | undefined) ?? PATH_USD

        console.log(`creator     ${admin.address}`)
        console.log(`name        ${options.name}`)
        console.log(`symbol      ${options.symbol}`)
        console.log('currency    USD            (immutable, only USD tokens pay fees)')
        console.log(`quoteToken  ${quoteToken}  (pathUSD)`)
        console.log(`salt        ${options.salt ?? '<random>'}`)

        const existing = context.deployment.tokenAddress
        if (existing) {
          const metadata = await client.token.getMetadata({ token: existing as Address })
          console.log(`\nACME_USD_ADDRESS is already set: ${existing}`)
          console.log(
            `  ${metadata.name} (${metadata.symbol})  supply ${formatUnits(metadata.totalSupply, 6)}`,
          )
          console.log('\nnothing to do, unset ACME_USD_ADDRESS to create a different token')
          await context.close()
          return
        }

        const balance = await client.token.getBalance({ account: admin.address, token: PATH_USD })
        console.log(`\nadmin pathUSD balance ${formatUnits(balance.amount, 6)}`)
        if (balance.amount === 0n) {
          throw new Error(
            'admin holds no pathUSD and cannot pay the creation fee, run: acme faucet',
          )
        }

        if (options.dryRun) {
          console.log('\n--dry-run: no transaction sent')
          await context.close()
          return
        }

        console.log('\ncreating…')
        const created = await client.token.createSync({
          name: options.name,
          symbol: options.symbol,
          currency: 'USD',
          quoteToken,
          ...(options.salt ? { salt: options.salt as Hex } : {}),
        })

        console.log(`\ncreated ${created.token}`)
        console.log(`  tx       ${created.receipt.transactionHash}`)
        console.log(`  explorer https://explore.testnet.tempo.xyz/address/${created.token}`)

        // Printed rather than written anywhere. Production reads these from the
        // deployment's secrets, so a database round trip would only serve local
        // convenience and couple setup to a service it does not need.
        console.log('\nSet these before running bootstrap:\n')
        console.log(`ACME_USD_ADDRESS=${created.token}`)
        console.log(`ACME_USD_FROM_BLOCK=${created.receipt.blockNumber}`)
        console.log('\nnext: acme bootstrap')
        await context.close()
      },
    )
