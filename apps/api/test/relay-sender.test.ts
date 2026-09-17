// Tokens sent to the treasury cannot be taken back. A redemption funded from
// the wrong wallet is money an operator has to return by hand, so the relay
// refuses the transaction before it is broadcast rather than after.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { assertDisposableDatabase, createDatabase, offramps, users } from '@acme/db'
import { encodeMemo, memoKeys } from '@acme/shared/memo'
import { inArray } from 'drizzle-orm'
import { Secp256k1 } from 'ox'
import { encodeFunctionData, type Hex, parseUnits } from 'viem'
import { Account } from 'viem/tempo'
import { wrongSender } from '../src/relay.js'

const databaseUrl = process.env.TEST_DATABASE_URL ?? 'postgres://acme:acme@localhost:5432/acme_test'
assertDisposableDatabase(databaseUrl)

const { db, sql: pg } = createDatabase(databaseUrl, { max: 2 })
const keys = memoKeys('test-secret-that-is-long-enough-to-pass')
const TOKEN = '0x20c0000000000000000000000000000000000099' as const
const ISSUER = '0x00000000000000000000000000000000000f1553' as const

const owner = Account.fromSecp256k1(Secp256k1.randomPrivateKey())
const stranger = Account.fromSecp256k1(Secp256k1.randomPrivateKey())

let intentId: string

// A real signed Tempo transaction, because the guard reads the sender out of
// the envelope. A hand-built object would not prove that it can.
async function signedTransfer(
  signer: typeof owner,
  memo: Hex,
  to: `0x${string}` = TOKEN,
): Promise<Hex> {
  // The Tempo envelope is not in viem's public union, so the shape is asserted
  return signer.signTransaction({
    type: 'tempo',
    chainId: 42431,
    nonce: 0,
    nonceKey: 0n,
    to,
    value: 0n,
    gas: 100_000n,
    maxFeePerGas: 1_000_000_000n,
    maxPriorityFeePerGas: 0n,
    data: encodeFunctionData({
      abi: [
        {
          name: 'transferWithMemo',
          type: 'function',
          inputs: [
            { name: 'to', type: 'address' },
            { name: 'amount', type: 'uint256' },
            { name: 'memo', type: 'bytes32' },
          ],
          outputs: [{ type: 'bool' }],
          stateMutability: 'nonpayable',
        },
      ] as const,
      args: [ISSUER, parseUnits('15', 6), memo],
    }),
  } as never) as Promise<Hex>
}

beforeAll(async () => {
  const [user] = await db
    .insert(users)
    .values({ address: owner.address.toLowerCase(), displayName: 'Relay', accountType: 'retail' })
    .returning()
  intentId = crypto.randomUUID()
  await db.insert(offramps).values({
    id: intentId,
    userId: user!.id,
    senderAddress: owner.address.toLowerCase(),
    payoutToken: 'bank_6789_0000',
    payoutLast4: '6789',
    amount: parseUnits('15', 6).toString(),
    usdCents: 1500,
    status: 'awaiting_transfer',
    expiresAt: new Date(Date.now() + 3_600_000),
  })
})

afterAll(async () => {
  await db.delete(offramps).where(inArray(offramps.id, [intentId]))
  await db.delete(users).where(inArray(users.address, [owner.address.toLowerCase()]))
  await pg.end()
})

const deps = () => ({ db, tokenAddress: TOKEN as `0x${string}`, memoKeys: keys })

describe('pre-broadcast sender check', () => {
  test('the owner funding their own redemption passes', async () => {
    const raw = await signedTransfer(owner, encodeMemo(intentId, keys))
    expect(await wrongSender(deps(), raw)).toBeNull()
  })

  test('a stranger funding it is rejected, naming the wallet that must send', async () => {
    const raw = await signedTransfer(stranger, encodeMemo(intentId, keys))
    const result = await wrongSender(deps(), raw)
    expect(result?.intentId).toBe(intentId)
    expect(result?.expected).toBe(owner.address.toLowerCase())
    expect(result?.actual).toBe(stranger.address.toLowerCase())
  })

  test('a memo we never issued is not ours to judge', async () => {
    const raw = await signedTransfer(stranger, `0x${'ab'.repeat(32)}`)
    expect(await wrongSender(deps(), raw)).toBeNull()
  })

  test('a memo for an intent we do not have passes through', async () => {
    const raw = await signedTransfer(stranger, encodeMemo(crypto.randomUUID(), keys))
    expect(await wrongSender(deps(), raw)).toBeNull()
  })

  test('a call to some other contract is not inspected', async () => {
    const other = '0x20c0000000000000000000000000000000000001' as const
    const raw = await signedTransfer(stranger, encodeMemo(intentId, keys), other)
    expect(await wrongSender(deps(), raw)).toBeNull()
  })

  test('an unreadable payload does not throw', async () => {
    expect(await wrongSender(deps(), '0xdeadbeef')).toBeNull()
  })

  test('with no token configured there is nothing to check', async () => {
    const raw = await signedTransfer(stranger, encodeMemo(intentId, keys))
    expect(await wrongSender({ db, memoKeys: keys, tokenAddress: undefined }, raw)).toBeNull()
  })
})
