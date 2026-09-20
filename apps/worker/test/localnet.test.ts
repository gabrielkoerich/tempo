// Proof that the chain path works against a real node, not a mock agreeing
// with itself. prool spawns `tempo node --dev`, which carries the TIP-20
// precompiles, so mint and the memo pairing are exercised for real.
//
// Opt-in: needs the binary from scripts/install-tempo.sh. Skipped otherwise.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { PATH_USD } from '@acme/shared/chain'
import { encodeMemo, memoKeys } from '@acme/shared/memo'
import { Instance } from 'prool'
import { Account, createClient, http } from 'viem/tempo'
import { decodeLogs } from '../src/indexer.js'

const BINARY = process.env.TEMPO_BIN ?? `${process.env.HOME}/.tempo/bin/tempo`
const PORT = Number(process.env.TEMPO_PORT ?? 8545)
const available = existsSync(BINARY)

// The dev genesis account, funded by the node itself
const DEV_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80'

describe.skipIf(!available)('localnet', () => {
  const instance = Instance.tempo({ binary: BINARY, port: PORT })
  const account = Account.fromSecp256k1(DEV_KEY)
  const client = createClient({
    account,
    testnet: true,
    feeToken: PATH_USD,
    transport: http(`http://localhost:${PORT}`),
  })

  beforeAll(async () => {
    await instance.start()
  }, 120_000)

  afterAll(async () => {
    await instance.stop()
  })

  test('a minted memo survives the round trip through decodeLogs', async () => {
    const created = await client.token.createSync({
      name: 'AcmeUSD',
      symbol: 'ACME',
      currency: 'USD',
      quoteToken: PATH_USD,
    })
    const token = created.token
    expect(token).toMatch(/^0x[0-9a-fA-F]{40}$/)

    // Creating a token does not confer minting, same split bootstrap sets up
    await client.token.grantRolesSync({ token, roles: ['issuer'], to: account.address })

    const keys = memoKeys('localnet-only-secret-long-enough-to-pass')
    const intentId = '3f1b2c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d'
    const recipient = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8'
    const amount = 1_500_000n

    const minted = await client.token.mintSync({
      token,
      to: recipient,
      amount,
      memo: encodeMemo(intentId, keys),
      validBefore: Math.floor(Date.now() / 1000) + 300,
    })
    expect(minted.receipt.status).toBe('success')

    const logs = await client.getLogs({
      address: token,
      fromBlock: minted.receipt.blockNumber,
      toBlock: minted.receipt.blockNumber,
    })

    const events = decodeLogs(logs as never, token, keys)
    const mint = events.find((event) => event.kind === 'mint')

    expect(mint).toBeDefined()
    // The pairing the indexer depends on: the memo rides a separate log from
    // the transfer, and this is what proves they are matched back together
    expect(mint?.intentId).toBe(intentId)
    expect(mint?.amount).toBe(amount)
    expect(mint?.toAddress.toLowerCase()).toBe(recipient.toLowerCase())
  }, 120_000)
})
