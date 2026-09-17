import type { Address, Hex } from 'viem'
import { Account, createClient, http, webSocket } from 'viem/tempo'

// Socket for live subscriptions, HTTP for reads a dropped socket must not lose
export function createChainClients(options: {
  rpcUrl: string
  // The issuer key, the worker mints and burns but holds no admin rights
  issuerPrivateKey: Hex
  // Paid in a token the issuer holds, never in AcmeUSD
  feeToken: Address
}) {
  const account = Account.fromSecp256k1(options.issuerPrivateKey)
  const wsUrl = options.rpcUrl.replace(/^http/, 'ws')

  const common = { account, testnet: true, feeToken: options.feeToken } as const

  return {
    account,
    http: createClient({ ...common, transport: http(options.rpcUrl) }),
    socket: createClient({ ...common, transport: webSocket(wsUrl) }),
  }
}

export type ChainClients = ReturnType<typeof createChainClients>
