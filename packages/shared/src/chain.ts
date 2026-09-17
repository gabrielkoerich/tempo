import type { Address } from 'viem'
import { tempoModerato } from 'viem/tempo/chains'

// Tempo Moderato testnet. Chain id 42431, verified live against `eth_chainId` -> 0xa5bf.
export const chain = tempoModerato

// Faucet-issued testnet stablecoins.
// AlphaUSD matters beyond being a test token: validators on Moderato accept
// fees in pathUSD and AlphaUSD, so it is the validator-side asset of the Fee
// AMM pool that lets users pay fees in AcmeUSD.
export const PATH_USD: Address = '0x20c0000000000000000000000000000000000000'
export const ALPHA_USD: Address = '0x20c0000000000000000000000000000000000001'

// The validator-preferred token we pair AcmeUSD against in the Fee AMM
export const VALIDATOR_TOKEN: Address = ALPHA_USD

export const TIP20_FACTORY: Address = '0x20fc000000000000000000000000000000000000'
export const FEE_MANAGER: Address = '0xfeec000000000000000000000000000000000000'

// Tempo derives TIP-20 addresses under a fixed 12-byte prefix. Anything
// outside it is not a TIP-20 and cannot be used as a fee token.
const TIP20_PREFIX = '0x20c000000000000000000000'

export function isTip20Address(address: Address): boolean {
  return address.toLowerCase().startsWith(TIP20_PREFIX)
}

export function explorerTx(hash: string): string {
  return `${chain.blockExplorers.default.url}/tx/${hash}`
}

export function explorerAddress(address: string): string {
  return `${chain.blockExplorers.default.url}/address/${address}`
}

// Expiring nonces cap out at 300s. We use a much shorter window on purpose:
// a treasury transaction that has not landed within it can never land at all,
// which is what makes a retry provably safe rather than a double-spend risk.
export const TX_VALIDITY_SECONDS = 60

// Confirmations before the indexer treats a log as settled
export const CONFIRMATIONS = 2
