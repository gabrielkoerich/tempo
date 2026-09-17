import { requireIssuer, requireToken } from '@acme/shared/deployment'
import type { Command } from 'commander'
import { formatUnits } from 'viem'
import { reconcile as runReconcile } from '../../../api/src/reconcile.js'
import { createContext } from '../context.js'

export const reconcile = (program: Command): Command =>
  program
    .command('admin:reconcile')
    .description('Check that the ledger agrees with the chain')
    .action(async () => {
      const context = createContext()
      const token = requireToken(context.deployment)
      const issuer = requireIssuer(context.deployment)

      const metadata = await context.reader().token.getMetadata({ token })
      const result = await runReconcile(context.db, {
        issuerAddress: issuer,
        chainSupply: metadata.totalSupply,
      })

      console.log(`supply      ${formatUnits(BigInt(result.supply), 6)} AcmeUSD`)
      console.log(`redeemable  ${formatUnits(BigInt(result.redeemable), 6)} AcmeUSD`)
      console.log(`reserve     $${(Number(result.reserveCents) / 100).toFixed(2)}`)

      if (result.ok) {
        console.log('\nno findings')
      } else {
        console.log(`\n${result.findings.length} finding(s)`)
        for (const finding of result.findings) {
          const amount = finding.amount ? ` (${formatUnits(BigInt(finding.amount), 6)})` : ''
          console.log(`  [${finding.severity}] ${finding.kind}${amount}`)
          console.log(`    ${finding.summary}`)
        }
      }

      await context.close()
      // Non-zero on a critical finding, so this is usable as a health check
      process.exitCode = result.findings.some((f) => f.severity === 'critical') ? 1 : 0
    })
