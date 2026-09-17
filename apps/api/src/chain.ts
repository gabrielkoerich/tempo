import type { Address } from 'viem'

// The three things the api reads from the chain.
//
// Narrow on purpose: this client holds no account and can sign nothing, and a
// small interface is what lets a test stand in for a node.
export type ChainReader = {
  token: {
    getMetadata: (args: {
      token: Address
    }) => Promise<{ totalSupply: bigint; paused?: boolean | undefined }>
    getBalance: (args: { account: Address; token: Address }) => Promise<bigint>
  }
  getBlockNumber: () => Promise<bigint>
}

// What the SDK hands back. A balance is a record, not a number, which is the
// distinction that matters below.
type Client = {
  token: {
    getMetadata: (args: {
      token: Address
    }) => Promise<{ totalSupply: bigint; paused?: boolean | undefined }>
    getBalance: (args: { account: Address; token: Address }) => Promise<{ amount: bigint }>
  }
  getBlockNumber: () => Promise<bigint>
}

// Converts at the boundary rather than asserting across it.
//
// `getBalance` resolves to `{ amount }`. Telling the compiler it was a bigint
// satisfied it and produced "[object Object]" on the page, where it reached
// BigInt() and took the screen down. A cast is the compiler being told
// something it cannot check; this reads the field.
export function narrowChain(client: Client): ChainReader {
  return {
    token: {
      getMetadata: (args) => client.token.getMetadata(args),
      getBalance: async (args) => (await client.token.getBalance(args)).amount,
    },
    getBlockNumber: () => client.getBlockNumber(),
  }
}
