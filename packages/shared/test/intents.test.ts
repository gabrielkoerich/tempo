import { describe, expect, test } from 'bun:test'
import {
  canTransitionOfframp,
  canTransitionOnramp,
  isTerminalOfframp,
  isTerminalOnramp,
  type OfframpStatus,
  type OnrampStatus,
  offrampTransitions,
  onrampTransitions,
} from '../src/intents.js'

describe('onramp: money before tokens', () => {
  test('a mint cannot be attempted before payment is authorized', () => {
    // The whole no-unbacked-coins invariant rests on this edge not existing
    expect(canTransitionOnramp('created', 'mint_pending')).toBe(false)
    expect(canTransitionOnramp('created', 'minted')).toBe(false)
    expect(canTransitionOnramp('payment_authorized', 'mint_pending')).toBe(true)
  })

  test('a failed payment never reaches a mint', () => {
    expect(isTerminalOnramp('payment_failed')).toBe(true)
    for (const to of Object.keys(onrampTransitions) as OnrampStatus[]) {
      expect(canTransitionOnramp('payment_failed', to)).toBe(false)
    }
  })

  test('a failed mint is retryable, because no tokens were created', () => {
    expect(canTransitionOnramp('mint_failed', 'mint_pending')).toBe(true)
  })

  test('minted is final: nothing may follow it', () => {
    expect(isTerminalOnramp('minted')).toBe(true)
    for (const to of Object.keys(onrampTransitions) as OnrampStatus[]) {
      expect(canTransitionOnramp('minted', to)).toBe(false)
    }
  })

  test('an in-flight mint cannot silently revert to authorized and mint twice', () => {
    expect(canTransitionOnramp('mint_pending', 'payment_authorized')).toBe(false)
  })
})

describe('offramp: tokens burned before dollars leave', () => {
  test('a payout cannot happen before the burn confirms', () => {
    expect(canTransitionOfframp('transfer_detected', 'payout_sent')).toBe(false)
    expect(canTransitionOfframp('burn_pending', 'payout_sent')).toBe(false)
    expect(canTransitionOfframp('burned', 'payout_sent')).toBe(true)
  })

  test('a failed burn is retryable, because the tokens still exist', () => {
    expect(canTransitionOfframp('burn_failed', 'burn_pending')).toBe(true)
  })

  test('payout is final', () => {
    expect(isTerminalOfframp('payout_sent')).toBe(true)
    for (const to of Object.keys(offrampTransitions) as OfframpStatus[]) {
      expect(canTransitionOfframp('payout_sent', to)).toBe(false)
    }
  })

  test('a burn cannot be re-run after it succeeded', () => {
    expect(canTransitionOfframp('burned', 'burn_pending')).toBe(false)
  })
})

describe('no state is a dead end unless it is meant to be', () => {
  test('every non-terminal onramp state has somewhere to go', () => {
    const terminal = new Set<OnrampStatus>(['minted', 'payment_failed', 'expired'])
    for (const [status, next] of Object.entries(onrampTransitions) as [
      OnrampStatus,
      OnrampStatus[],
    ][]) {
      expect(next.length === 0).toBe(terminal.has(status))
    }
  })

  test('every declared target is itself a known state', () => {
    for (const next of Object.values(onrampTransitions)) {
      for (const to of next) {
        expect(onrampTransitions[to]).toBeDefined()
      }
    }
    for (const next of Object.values(offrampTransitions)) {
      for (const to of next) {
        expect(offrampTransitions[to]).toBeDefined()
      }
    }
  })
})
