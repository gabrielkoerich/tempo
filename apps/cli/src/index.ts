#!/usr/bin/env bun
import { Command } from 'commander'
import { CLI } from './cli.js'
import {
  airdrop,
  bootstrap,
  keys,
  migrate,
  reconcile,
  replay,
  returnSurplus,
  tokenCreate,
} from './commands/index.js'

const program = new Command()
  .name('acme')
  .description('Operator tools for the AcmeUSD stablecoin on Tempo')
  .version('1.0.0')

const cli = new CLI(program)

// Grouped by what a command acts on, which is what the prefix names. Within a
// group they read in the order an operator runs them.
cli.register([
  // The database and the derived state in it
  migrate,
  replay,
  // The token on chain
  tokenCreate,
  bootstrap,
  // Keys, funding and checks. Operator actions, not part of running the app
  keys,
  airdrop,
  reconcile,
  returnSurplus,
])

try {
  await cli.run(process.argv)
} catch (error) {
  // Operator tools should fail as one line, not a stack trace
  console.error(`\nerror: ${(error as Error).message}`)
  process.exit(1)
}
