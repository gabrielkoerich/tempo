import { ALPHA_USD, PATH_USD } from '@acme/shared/chain'
import type { Command } from 'commander'
import { type Address, formatUnits, isAddress } from 'viem'
import { createContext, type Role } from '../context.js'

const FAUCET_TOKENS: { label: string; address: Address }[] = [
  { label: 'pathUSD ', address: PATH_USD },
  { label: 'AlphaUSD', address: ALPHA_USD },
  { label: 'BetaUSD ', address: '0x20c0000000000000000000000000000000000002' },
  { label: 'ThetaUSD', address: '0x20c0000000000000000000000000000000000003' },
]

const ROLES: Role[] = ['admin', 'issuer', 'feePayer']

export const airdrop = (program: Command): Command =>
  program
    .command('admin:airdrop')
    .description('Request testnet stablecoins for our keys, or for any address')
    .argument('[addresses...]', 'Addresses to fund, defaults to our three keys')
    .option('--balances', 'Show balances without requesting anything')
    .action(async (addresses: string[], options: { balances?: boolean }) => {
      // These are the faucet's own test tokens, never AcmeUSD. Only our keys
      // need them, to pay their own fees and stock the fee pools
      const context = createContext()
      const client = context.reader()

      let targets: Address[]
      if (addresses.length > 0) {
        for (const value of addresses) {
          // strict:false skips the checksum, a lower-cased address is still valid
          if (!isAddress(value, { strict: false })) {
            throw new Error(`not an address: ${value}`)
          }
        }
        targets = addresses.map((value) => value.toLowerCase() as Address)
      } else {
        targets = []
        for (const role of ROLES) {
          try {
            const account = context.account(role)
            console.log(`  ${role.padEnd(8)} ${account.address}`)
            targets.push(account.address)
          } catch {
            console.log(`  ${role.padEnd(8)} not configured, skipping`)
          }
        }
        if (targets.length === 0) {
          throw new Error('no addresses given and no keys configured, run: acme keys')
        }
      }

      console.log(`\nfaucet ${context.rpcUrl} chain ${await client.getChainId()}`)

      for (const address of targets) {
        console.log(`\n${address}`)
        await show(client, address, 'before')
        if (options.balances) {
          continue
        }
        const hashes = await client.faucet.fundSync({ account: address })
        console.log(`  funded in ${hashes.length} transaction(s)`)
        await show(client, address, 'after')
      }

      if (options.balances) {
        console.log('\n--balances: nothing requested')
      }
      await context.close()
    })

async function show(
  client: ReturnType<ReturnType<typeof createContext>['reader']>,
  address: Address,
  label: string,
): Promise<void> {
  console.log(`  ${label}`)
  for (const token of FAUCET_TOKENS) {
    const balance = await client.token.getBalance({ account: address, token: token.address })
    console.log(`    ${token.label}  ${formatUnits(balance.amount, 6).padStart(14)}`)
  }
}
