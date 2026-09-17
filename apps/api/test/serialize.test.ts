// What a client is allowed to see of an intent.
//
// These are allow lists, not rows. Bank tokens, account last four, sender
// addresses and user ids all live on these tables, and the reason none of them
// has ever reached a browser is that nobody named them here.
import { describe, expect, test } from 'bun:test'
import { serializeOfframp, serializeOnramp } from '../src/routes/serialize.js'

// Every column the tables actually carry, including the ones that must not
// leave. Spread over the input so adding a field to the row cannot quietly add
// it to the response.
const secrets = {
  userId: 'a-user-row-id',
  senderAddress: `0x${'a1'.repeat(20)}`,
  payoutToken: 'bank_6789_0000',
  payoutLast4: '6789',
  attempts: 3,
  nextAttemptAt: new Date(),
  memo: `0x${'ff'.repeat(32)}`,
}

const onrampRow = {
  ...secrets,
  id: 'onramp-1',
  usdCents: 2500,
  amount: '25000000',
  status: 'minted',
  txHash: `0x${'ab'.repeat(32)}`,
  lastError: null,
  createdAt: new Date('2026-09-19T10:00:00Z'),
  updatedAt: new Date('2026-09-19T10:01:00Z'),
}

const offrampRow = {
  ...secrets,
  id: 'offramp-1',
  amount: '25000000',
  receivedAmount: '25000000',
  usdCents: 2500,
  status: 'payout_sent',
  depositTxHash: `0x${'cd'.repeat(32)}`,
  burnTxHash: `0x${'ef'.repeat(32)}`,
  lastError: null,
  expiresAt: new Date('2026-09-19T11:00:00Z'),
  createdAt: new Date('2026-09-19T10:00:00Z'),
  updatedAt: new Date('2026-09-19T10:01:00Z'),
}

describe('an onramp as the client sees it', () => {
  const out = serializeOnramp(onrampRow) as Record<string, unknown>

  test('it carries what the screen needs', () => {
    expect(out.id).toBe('onramp-1')
    expect(out.amount).toBe('25000000')
    expect(out.status).toBe('minted')
    expect(out.usdCents).toBe(2500)
  })

  test.each(Object.keys(secrets))('it does not carry %p', (field) => {
    expect(out).not.toHaveProperty(field)
  })

  // Renamed on the way out. `lastError` is an operational column; what the
  // client gets is the sentence it may show.
  test('the failure reason is named for the reader, not for the table', () => {
    expect(serializeOnramp({ ...onrampRow, lastError: 'That payment was declined.' }).error).toBe(
      'That payment was declined.',
    )
    expect(out).not.toHaveProperty('lastError')
  })
})

describe('a redemption as the client sees it', () => {
  const out = serializeOfframp(offrampRow) as Record<string, unknown>

  test('it carries both amounts, because they can differ', () => {
    // What arrived is authoritative, not what was asked for
    expect(out.amount).toBe('25000000')
    expect(out.receivedAmount).toBe('25000000')
  })

  test('it carries both transaction hashes, which are public anyway', () => {
    expect(out.depositTxHash).toBeTruthy()
    expect(out.burnTxHash).toBeTruthy()
  })

  test.each(Object.keys(secrets))('it does not carry %p', (field) => {
    expect(out).not.toHaveProperty(field)
  })

  // The whole point of the allow list: the payout destination is the most
  // sensitive thing on the row and the client never needs it
  test('it names no bank account', () => {
    expect(JSON.stringify(out)).not.toContain('6789')
    expect(JSON.stringify(out)).not.toContain('bank_')
  })
})
