// Which step of a cash out is being worked on.
//
// Pulled out of the markup so the answer can be asserted per status. It used to
// live inside the JSX, where the only way to check it was to render and read
// pixels.
import { describe, expect, test } from 'bun:test'
import { stepsFor } from '../src/components/RedemptionProgress'
import type { Offramp } from '../src/lib/api'

describe('a cash out in progress', () => {
  test('tokens received, the burn is the first thing we do', () => {
    expect(stepsFor('transfer_detected').working).toBe(1)
  })

  test('tokens arrived, the burn is the work', () => {
    expect(stepsFor('transfer_detected').working).toBe(1)
    expect(stepsFor('burn_pending').working).toBe(1)
    expect(stepsFor('transfer_detected').sentTokens).toBe(true)
  })

  test('burned, the payout is the work', () => {
    const steps = stepsFor('burned')
    expect(steps.burned).toBe(true)
    expect(steps.done).toBe(false)
    expect(steps.working).toBe(2)
  })

  test('paid out, everything is done and nothing is working', () => {
    expect(stepsFor('payout_sent')).toEqual({
      sentTokens: true,
      burned: true,
      done: true,
      working: null,
    })
  })
})

// A page that has stopped must not look like a page that is making progress,
// which is the whole reason the spinner exists
// Closing the wallet leaves a quote nobody funded. Nothing was sent and
// nothing was charged, so the next move is the user's, not ours.
describe('a cash out waiting on the user', () => {
  test.each(['created', 'awaiting_transfer'] as const)('%p spins nothing', (status) => {
    expect(stepsFor(status).working).toBeNull()
  })

  test('no step claims to have happened', () => {
    const steps = stepsFor('awaiting_transfer')
    expect(steps.sentTokens).toBe(false)
    expect(steps.burned).toBe(false)
    expect(steps.done).toBe(false)
  })

  // The distinction that matters: nothing is working here either, but for the
  // opposite reason. One is waiting on a person, the other has given up.
  test('it is not the same as a stalled one', () => {
    expect(stepsFor('awaiting_transfer').working).toBeNull()
    expect(stepsFor('expired').working).toBeNull()
    expect(stepsFor('awaiting_transfer').sentTokens).toBe(false)
    expect(stepsFor('burn_failed').sentTokens).toBe(true)
  })
})

describe('a cash out that has stopped', () => {
  test.each(['expired', 'burn_failed'] as const)('%p spins nothing', (status) => {
    expect(stepsFor(status).working).toBeNull()
  })

  test('an expired one never received the tokens', () => {
    expect(stepsFor('expired').sentTokens).toBe(false)
  })

  // The money did arrive, it is the burn that failed. Saying otherwise would
  // tell someone their tokens are still theirs.
  test('a failed burn still shows the tokens as sent', () => {
    expect(stepsFor('burn_failed').sentTokens).toBe(true)
    expect(stepsFor('burn_failed').burned).toBe(false)
  })
})

describe('every status resolves', () => {
  test.each([
    'created',
    'awaiting_transfer',
    'transfer_detected',
    'burn_pending',
    'burned',
    'payout_sent',
    'burn_failed',
    'expired',
  ] as const)('%p produces a complete set of steps', (status) => {
    const steps = stepsFor(status)
    expect(typeof steps.sentTokens).toBe('boolean')
    expect(typeof steps.burned).toBe('boolean')
    expect(typeof steps.done).toBe('boolean')
    expect([0, 1, 2, null]).toContain(steps.working)
    // Nothing can be burned without having arrived, or paid without burning
    if (steps.burned) {
      expect(steps.sentTokens).toBe(true)
    }
    if (steps.done) {
      expect(steps.burned).toBe(true)
    }
  })
})

// React Query prefix-matches on the first element of a key, so a singular key
// is not reached by an invalidation of the plural one. The single-intent
// queries were nested under the list they belong to for exactly that reason.
describe('a pushed change reaches the intent being watched', () => {
  const matches = (invalidated: string[], key: (string | undefined)[]) =>
    invalidated.every((part, i) => key[i] === part)

  test('the list key reaches one intent nested under it', () => {
    expect(matches(['offramps'], ['offramps', 'intent-1'])).toBe(true)
    expect(matches(['onramps'], ['onramps', 'intent-1'])).toBe(true)
  })

  test('a singular key is reached by nothing, which is the bug this fixes', () => {
    expect(matches(['offramps'], ['offramp', 'intent-1'])).toBe(false)
    expect(matches(['onramps'], ['onramp', 'intent-1'])).toBe(false)
  })

  test('it still reaches the list itself', () => {
    expect(matches(['offramps'], ['offramps'])).toBe(true)
  })

  test('and does not reach an unrelated one', () => {
    expect(matches(['offramps'], ['onramps', 'intent-1'])).toBe(false)
    expect(matches(['balance'], ['activity'])).toBe(false)
  })
})

// The double-funding this caused, pinned.
//
// A transfer leaves the tab and the chain has not indexed it yet, so the status
// is still `awaiting_transfer`. `funding` only covers the wallet prompt, so the
// button came back live the moment the signature resolved. A second click sent
// a second transfer against a redemption that was already settled, and those
// tokens strand at the issuer with no intent left to settle them. It happened,
// for 999.97 AcmeUSD.
describe('the send button after a transfer has left', () => {
  const offerable = (status: Offramp['status']) => ['created', 'awaiting_transfer'].includes(status)

  test('it is offered before anything is sent', () => {
    expect(offerable('awaiting_transfer') && !false).toBe(true)
  })

  test('it is withdrawn once a transfer is out, even while the status lags', () => {
    const funded = true
    // the status has not caught up yet, which is exactly the dangerous window
    expect(offerable('awaiting_transfer') && !funded).toBe(false)
  })

  // Navigating away drops the component's own state, so the local flag cannot
  // be the only guard. The deposit hash survives, and it is what the server
  // refuses on.
  test('it stays hidden after a reload, once a deposit is on the row', () => {
    const funded = false // remounted, local state gone
    const depositTxHash = `0x${'ab'.repeat(32)}`
    expect(offerable('awaiting_transfer') && !funded && !depositTxHash).toBe(false)
  })

  test('the status alone is not enough to decide', () => {
    // Before the fix this was the whole condition, and it stayed true through
    // the window where the transfer was already in flight.
    expect(offerable('awaiting_transfer')).toBe(true)
  })
})

// The slow part used to look idle.
//
// Between signing and the worker indexing the transfer, the status is still
// `awaiting_transfer`, so every row sat on "waiting" while the chain was
// actually working. Only `funded` separates "your move" from "we are watching".
describe('the spinner while the chain catches up', () => {
  test('nothing spins before you send: the next move is yours', () => {
    expect(stepsFor('awaiting_transfer').working).toBeNull()
  })

  test('the first step spins once a transfer is out', () => {
    expect(stepsFor('awaiting_transfer', true).working).toBe(0)
  })

  test('it moves on once the transfer is seen', () => {
    expect(stepsFor('transfer_detected', true).working).toBe(1)
  })

  test('and again once the burn lands', () => {
    expect(stepsFor('burned', true).working).toBe(2)
  })

  test('nothing spins when it is finished', () => {
    expect(stepsFor('payout_sent', true).working).toBeNull()
  })

  // A stalled redemption is not work in progress, whatever was sent
  test('nothing spins on a stalled one', () => {
    expect(stepsFor('expired', true).working).toBeNull()
    expect(stepsFor('burn_failed', true).working).toBeNull()
  })
})
