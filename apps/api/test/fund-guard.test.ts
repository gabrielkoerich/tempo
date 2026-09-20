// The only server-side stop on funding a redemption twice.
//
// A wallet broadcasts its own transfers, so the relay never sees one and cannot
// refuse it. The browser has to ask before it sends, and this is the answer.
// Without it, a second click funded a redemption that was already settled and
// 999.97 AcmeUSD stranded at the issuer with no intent left to settle them.
// That happened.
import { describe, expect, test } from 'bun:test'
import { canFund } from '../src/offramp.js'

const waiting = { depositTxHash: null, status: 'awaiting_transfer' }

describe('may this redemption be funded', () => {
  test('yes, while it is waiting and nothing has arrived', () => {
    expect(canFund(waiting)).toBeNull()
  })

  test('no, once a deposit has arrived', () => {
    const refused = canFund({ ...waiting, depositTxHash: `0x${'ab'.repeat(32)}` })
    expect(refused?.status).toBe(409)
    expect(refused?.error).toMatch(/already been funded/)
  })

  // The window that caused the incident: the transfer is on chain but the
  // worker has not indexed it, so the status still reads awaiting_transfer.
  // The deposit hash is what closes it.
  test('the hash decides, not the status', () => {
    expect(
      canFund({ depositTxHash: `0x${'cd'.repeat(32)}`, status: 'awaiting_transfer' }),
    ).not.toBeNull()
  })

  test.each(['transfer_detected', 'burn_pending', 'burned', 'payout_sent', 'expired'])(
    'no, once it has moved past waiting: %p',
    (status) => {
      expect(canFund({ depositTxHash: null, status })?.status).toBe(409)
    },
  )

  test('the refusal says what happened, without a stack trace', () => {
    const refused = canFund({ ...waiting, status: 'payout_sent' })
    expect(refused?.error).toMatch(/no longer waiting/)
    expect(refused?.error).not.toMatch(/undefined|Error|null/)
  })
})
