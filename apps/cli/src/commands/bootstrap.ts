import { FEE_MANAGER, PATH_USD } from '@acme/shared/chain'
import { requireToken } from '@acme/shared/deployment'
import type { Command } from 'commander'
import { type Address, parseUnits } from 'viem'
import { Abis } from 'viem/tempo'
import { createContext, type Role, step, usd } from '../context.js'

// A minority token in 7% of blocks is missed by a 20-block sample 29% of the
// time, and a missing pool rejects every transaction that validator proposes
const SAMPLE_BLOCKS = 100n
const MIN_GAS_BALANCE = parseUnits('100', 6)

export const bootstrap = (program: Command): Command =>
  program
    .command('token:bootstrap')
    .description('Grant roles and seed fee pools for an existing token')
    .option('--pool-target <amount>', 'Validator tokens to hold per fee pool', '500')
    .option('--sample <blocks>', 'Blocks to sample for validator preferences', '100')
    .action(async (options: { poolTarget: string; sample: string }) => {
      const context = createContext()
      const poolTarget = parseUnits(options.poolTarget, 6)
      const sampleBlocks = BigInt(options.sample || SAMPLE_BLOCKS)

      const admin = context.account('admin')
      const issuer = context.account('issuer')
      const feePayer = context.account('feePayer')
      const client = context.signer('admin')

      step('keys')
      console.log(`  admin     ${admin.address}   DEFAULT_ADMIN, pause`)
      console.log(`  issuer    ${issuer.address}   ISSUER_ROLE, receives redemptions`)
      console.log(`  feePayer  ${feePayer.address}   sponsors user fees`)
      console.log(`  chain ${await client.getChainId()}  block ${await client.getBlockNumber()}`)

      step('funding keys with pathUSD for their own fees')
      for (const [label, role] of [
        ['admin   ', 'admin'],
        ['issuer  ', 'issuer'],
        ['feePayer', 'feePayer'],
      ] as [string, Role][]) {
        const address = context.account(role).address
        const balance = await client.token.getBalance({ account: address, token: PATH_USD })
        if (balance.amount >= MIN_GAS_BALANCE) {
          console.log(`  ${label} ${usd(balance.amount).padStart(14)} pathUSD, ok`)
          continue
        }
        await client.faucet.fundSync({ account: address })
        const after = await client.token.getBalance({ account: address, token: PATH_USD })
        console.log(`  ${label} ${usd(after.amount).padStart(14)} pathUSD, funded`)
      }

      step('AcmeUSD token')
      const tokenAddress = requireToken(context.deployment)
      const metadata = await client.token.getMetadata({ token: tokenAddress })
      console.log(`  ${tokenAddress}`)
      console.log(
        `  ${metadata.name} (${metadata.symbol}) ${metadata.decimals}dp  supply ${usd(metadata.totalSupply)}`,
      )
      console.log(`  quoteToken ${metadata.quoteToken}`)
      if (metadata.currency !== 'USD') {
        throw new Error(`currency is ${metadata.currency}, not USD`)
      }
      if (metadata.quoteToken?.toLowerCase() !== PATH_USD.toLowerCase()) {
        console.warn('  warning: quote token is not pathUSD, fee routing loses its fallback')
      }

      // The factory grants DEFAULT_ADMIN_ROLE and nothing else, so issuer and
      // pause have to be granted explicitly
      step('roles')
      for (const [role, holder, why] of [
        ['issuer', issuer.address, 'mint and burn'],
        ['pause', admin.address, 'emergency stop'],
        ['unpause', admin.address, 'resume after a stop'],
      ] as const) {
        const has = await client.token.hasRole({ token: tokenAddress, role, account: holder })
        if (has) {
          console.log(`  ${role.padEnd(8)} ${holder}, already granted`)
          continue
        }
        await client.token.grantRolesSync({ token: tokenAddress, roles: [role], to: holder })
        console.log(`  ${role.padEnd(8)} ${holder}, granted (${why})`)
      }

      // A hot key that could grant itself more power would defeat the split
      const issuerIsAdmin = await client.token.hasRole({
        token: tokenAddress,
        role: 'defaultAdmin',
        account: issuer.address,
      })
      if (issuerIsAdmin) {
        throw new Error('issuer holds DEFAULT_ADMIN_ROLE, role separation is broken')
      }
      console.log('  checked: issuer does not hold DEFAULT_ADMIN_ROLE')

      // Which token a validator wants is an operational fact that rotates, so
      // sample the chain rather than hardcoding one
      step(`sampling validator fee preferences over ${sampleBlocks} blocks`)
      const head = await client.getBlockNumber()
      const preferences = new Map<Address, number>()
      for (let i = 0n; i < sampleBlocks; i++) {
        const block = await client.getBlock({ blockNumber: head - i })
        const token = (await client.readContract({
          address: FEE_MANAGER,
          abi: Abis.feeManager,
          functionName: 'validatorTokens',
          args: [block.miner],
        })) as Address
        preferences.set(token, (preferences.get(token) ?? 0) + 1)
      }
      for (const [token, count] of preferences) {
        console.log(`  ${token}  ${count}/${sampleBlocks}`)
      }

      step('fee pools')
      for (const validatorToken of preferences.keys()) {
        if (validatorToken.toLowerCase() === tokenAddress.toLowerCase()) {
          continue
        }
        const pool = await client.amm.getPool({ userToken: tokenAddress, validatorToken })
        const shortfall = poolTarget - pool.reserveValidatorToken
        if (shortfall <= 0n) {
          console.log(`  ${validatorToken} reserve ${usd(pool.reserveValidatorToken)}, at target`)
          continue
        }
        const balance = await client.token.getBalance({
          account: admin.address,
          token: validatorToken,
        })
        if (balance.amount < shortfall) {
          console.warn(
            `  ${validatorToken} needs ${usd(shortfall)}, admin holds ${usd(balance.amount)}, skipped`,
          )
          continue
        }
        // Single-sided, so seeding liquidity mints no AcmeUSD
        await client.amm.mintSync({
          to: admin.address,
          userTokenAddress: tokenAddress,
          validatorTokenAddress: validatorToken,
          validatorTokenAmount: shortfall,
        })
        const after = await client.amm.getPool({ userToken: tokenAddress, validatorToken })
        console.log(
          `  ${validatorToken} seeded +${usd(shortfall)} to ${usd(after.reserveValidatorToken)}`,
        )
      }

      // Printed, not stored. The API needs this because it holds no issuer key
      // and cannot derive the address itself.
      step('set this in the deployment')
      console.log(`\nISSUER_ADDRESS=${issuer.address}\n`)

      step('verifying AcmeUSD works as a fee token')
      const validated = await client.fee.validateToken({ token: tokenAddress })
      console.log(`  ok: ${validated.metadata.symbol} currency=${validated.metadata.currency}`)

      step('done')
      console.log(`  token ${tokenAddress}`)
      await context.close()
    })
