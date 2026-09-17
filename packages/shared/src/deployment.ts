import type { Address } from 'viem'

// Facts produced by `acme token:create` and `acme bootstrap`, then set as env.
//
// These were once rows in a config table. The table made the setup commands
// depend on the database for something production never reads back: an operator
// runs the commands once and pastes the output into their deployment secrets.
export type Deployment = {
  tokenAddress: Address | undefined
  issuerAddress: Address | undefined
  // Where the token's history starts, so a cold indexer does not guess
  fromBlock: bigint | undefined
}

export function readDeployment(env: NodeJS.ProcessEnv = process.env): Deployment {
  return {
    tokenAddress: (env.ACME_USD_ADDRESS || undefined) as Address | undefined,
    issuerAddress: (env.ISSUER_ADDRESS || undefined) as Address | undefined,
    fromBlock: env.ACME_USD_FROM_BLOCK ? BigInt(env.ACME_USD_FROM_BLOCK) : undefined,
  }
}

export function requireToken(deployment: Deployment): Address {
  if (!deployment.tokenAddress) {
    throw new Error('missing ACME_USD_ADDRESS, run: acme token:create')
  }
  return deployment.tokenAddress
}

export function requireIssuer(deployment: Deployment): Address {
  if (!deployment.issuerAddress) {
    throw new Error('missing ISSUER_ADDRESS, run: acme bootstrap')
  }
  return deployment.issuerAddress
}
