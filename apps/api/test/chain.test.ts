// Converting at the boundary rather than asserting across it.
//
// `getBalance` resolves to `{ amount }`, not to a number. Telling the compiler
// it was a bigint satisfied the compiler and shipped "[object Object]" to the
// admin page, where it reached BigInt() and took the screen down. A cast is the
// compiler being told something it cannot check.
import { describe, expect, test } from 'bun:test'
import { narrowChain } from '../src/chain.js'

const TOKEN = `0x${'20'.repeat(20)}` as const
const ACCOUNT = `0x${'a1'.repeat(20)}` as const

function client(balance: bigint) {
  return {
    token: {
      getMetadata: async () => ({ totalSupply: 42n }),
      getBalance: async () => ({ amount: balance }),
    },
    getBlockNumber: async () => 100n,
  }
}

describe('a balance crossing the boundary', () => {
  test('arrives as a bigint, not as the record it was sent in', async () => {
    const chain = narrowChain(client(999_999_973_699n))
    const balance = await chain.token.getBalance({ account: ACCOUNT, token: TOKEN })

    expect(typeof balance).toBe('bigint')
    expect(balance).toBe(999_999_973_699n)
  })

  // The actual failure: a record stringifies to something BigInt refuses
  test('it survives the round trip a response puts it through', async () => {
    const chain = narrowChain(client(1_000_000n))
    const balance = await chain.token.getBalance({ account: ACCOUNT, token: TOKEN })

    const serialized = balance.toString()
    expect(serialized).toBe('1000000')
    expect(serialized).not.toContain('object')
    expect(() => BigInt(serialized)).not.toThrow()
  })

  test('zero is a balance like any other, not an absent one', async () => {
    const chain = narrowChain(client(0n))
    expect(await chain.token.getBalance({ account: ACCOUNT, token: TOKEN })).toBe(0n)
  })
})

describe('the rest of the surface passes through', () => {
  test('supply is already a bigint and is not touched', async () => {
    const chain = narrowChain(client(0n))
    const metadata = await chain.token.getMetadata({ token: TOKEN })
    expect(metadata.totalSupply).toBe(42n)
  })

  test('the block number is what the node said', async () => {
    expect(await narrowChain(client(0n)).getBlockNumber()).toBe(100n)
  })
})
