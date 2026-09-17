import { encodeFunctionData, erc20Abi, isAddress } from 'viem'
import { estimateGas, getGasPrice } from 'wagmi/actions'
import { config } from './wagmi.config'

// What a transfer will cost the sender, in AcmeUSD.
//
// Two facts make this necessary rather than decorative. Fees are charged *on
// top of* the transfer in the same token, so a user can never send their whole
// balance. And the protocol reserves `gas_limit * gas_price` up front, not the
// eventual cost, so the balance check has to use the reservation, or a user
// who can afford the real fee still fails.
//
// Sending to an address that does not exist yet also costs far more, because
// account creation is 250,000 gas. That is a ~17x difference, so it is shown
// rather than discovered.
// The parts, not just the total.
//
// This fee is not a constant: sending to an address that does not exist yet
// pays 250,000 gas to create it, roughly seventeen times a plain transfer. A
// user who sees only the total has no way to tell an expensive recipient from
// an expensive network, so the pieces travel with it.
export type TransferFee = { fee: bigint; gas: bigint; limit: bigint; gasPrice: bigint }

export async function estimateTransferFee(input: {
  token: `0x${string}`
  from: `0x${string}`
  to: string
  amount: bigint
}): Promise<TransferFee> {
  if (!isAddress(input.to, { strict: false })) {
    throw new Error('invalid recipient')
  }

  const data = encodeFunctionData({
    abi: erc20Abi,
    functionName: 'transfer',
    args: [input.to as `0x${string}`, input.amount],
  })

  const [gas, gasPrice] = await Promise.all([
    estimateGas(config, { account: input.from, to: input.token, data }),
    getGasPrice(config),
  ])

  // The reservation is the limit, so use it with headroom, since the
  // estimate is not the limit the wallet will ultimately sign.
  const limit = (gas * 12n) / 10n
  const fee = limit * gasPrice

  // Fees are denominated in the fee token's units. Gas price is quoted in
  // 18-decimal terms while TIP-20 tokens are 6dp, so scale down.
  return { fee: fee / 10n ** 12n, gas, limit, gasPrice }
}

// What ACME absorbs to put a first balance on chain.
//
// A first mint pays to create the recipient's account, 250,000 gas, which
// swamps the mint itself. That cost is real and the user never sees it, so it
// is worth showing struck through rather than asserting "free" and leaving them
// to wonder where the catch is.
//
// The gas price is live; the limit is the documented account-creation cost, so
// this is an estimate of a first mint rather than a quote.
const ACCOUNT_CREATION_GAS = 250_000n

export async function currentIssueFee(): Promise<bigint> {
  const gasPrice = await getGasPrice(config)
  return (ACCOUNT_CREATION_GAS * gasPrice) / 10n ** 12n
}

// Gas price in gwei, for display. Nine decimals down from wei.
export function gwei(price: bigint): string {
  const whole = price / 10n ** 9n
  const fraction = (price % 10n ** 9n).toString().padStart(9, '0').slice(0, 2)
  return `${whole}.${fraction}`
}

// The most that can actually be sent.
//
// Naively this is the balance; in practice it is the balance minus the fee,
// because the fee is taken on top. Offering the full balance builds a
// transaction the network rejects.
export function maxSendable(balance: bigint, fee: bigint): bigint {
  const max = balance - fee
  return max > 0n ? max : 0n
}

// Can this send actually succeed? Fees are additive, so check the sum
export function canAfford(balance: bigint, amount: bigint, fee: bigint): boolean {
  return amount > 0n && amount + fee <= balance
}

// Dollars only exist to the cent
const UNITS_PER_CENT = 10_000n

// What a redemption actually pays out, when the fee comes out of the amount
// rather than on top of it.
//
// "Cash out 25" meant 25 plus a fee, so typing your whole balance always
// failed. Here it means 25 leaves, and what reaches the bank is the rest. The
// floor to whole cents is what makes the payout expressible in dollars at all,
// and its remainder stays in the wallet rather than disappearing.
export function redeemable(total: bigint, fee: bigint): bigint {
  const net = total - fee
  if (net <= 0n) {
    return 0n
  }
  return (net / UNITS_PER_CENT) * UNITS_PER_CENT
}
