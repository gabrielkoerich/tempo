import type { Command } from 'commander'
import { Secp256k1 } from 'ox'
import { bytesToHex } from 'viem'
import { Account } from 'viem/tempo'

const ROLES = [
  ['ADMIN_PRIVATE_KEY', 'DEFAULT_ADMIN plus pause and unpause. Bootstrap and emergencies only.'],
  ['ISSUER_PRIVATE_KEY', 'ISSUER_ROLE. Mints onramps, receives redemptions, burns them.'],
  ['FEE_PAYER_PRIVATE_KEY', 'No token roles. Holds pathUSD, sponsors user fees.'],
] as const

export const keys = (program: Command): Command =>
  program
    .command('admin:keys')
    .description('Generate the keys and secrets the system uses')
    .action(() => {
      // Development convenience. In production the admin key belongs in an HSM
      // or behind a multisig, not in an env file
      for (const [name, purpose] of ROLES) {
        const privateKey = Secp256k1.randomPrivateKey()
        console.log(`# ${purpose}`)
        console.log(`# address ${Account.fromSecp256k1(privateKey).address}`)
        console.log(`${name}=${privateKey}\n`)
      }

      // Not a chain key. It keys the memos that tie onchain movements to ledger
      // rows, so rotating it orphans every redemption already in flight
      console.log('# Keys onchain memos. Permanent for a deployment.')
      console.log(
        `MEMO_SECRET=${bytesToHex(crypto.getRandomValues(new Uint8Array(32))).slice(2)}\n`,
      )
    })
