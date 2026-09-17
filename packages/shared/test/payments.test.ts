// The rails are stubs, so what is worth testing is not that they move money but
// that each refuses what it should and that the interface holds for both.
import { describe, expect, test } from 'bun:test'
import {
  describeFailure,
  PaymentFailure,
  type PaymentRail,
  payoutRail,
  RailId,
  railFor,
  rails,
} from '../src/payments.js'

const CARD = { number: '4242424242424242', expiry: '12/30', cvc: '123' }
const BANK = { routingNumber: '110000000', accountNumber: '000123456789' }
const INTENT = '9b19e51f-f521-42aa-ac07-0cb40b152243'

describe('the rail interface', () => {
  const every: PaymentRail[] = Object.values(rails)

  test('every rail can be looked up by its own id', () => {
    for (const rail of every) {
      expect(railFor(rail.id)).toBe(rail)
    }
  })

  test('the registry is keyed by the rail ids', () => {
    expect(Object.keys(rails).sort()).toEqual(Object.values(RailId).sort())
  })

  test('an unknown id resolves to nothing rather than a default', () => {
    expect(railFor('paypal')).toBeUndefined()
    expect(railFor('')).toBeUndefined()
  })

  test('every rail declares what it can do', () => {
    for (const rail of every) {
      expect(typeof rail.canCharge).toBe('boolean')
      expect(typeof rail.canPayOut).toBe('boolean')
    }
  })

  test('a rail that cannot do something refuses rather than throws', () => {
    // The onramp and the payout both ask before calling, but a stub that threw
    // would turn a caller's bug into a 500 instead of a handled failure
    for (const rail of every) {
      if (!rail.canPayOut) {
        expect(rail.payout({ token: 't', last4: '0000' }, 500, INTENT).ok).toBe(false)
        expect(rail.tokenize(BANK).ok).toBe(false)
      }
    }
  })
})

describe('card', () => {
  const card = rails.card

  test('takes money', () => {
    expect(card.charge(CARD, INTENT).ok).toBe(true)
  })

  test('cannot send money, because a redemption is not a refund', () => {
    expect(card.canPayOut).toBe(false)
    const result = card.payout({ token: 't', last4: '0000' }, 500, INTENT)
    expect(result.ok).toBe(false)
    expect(result.ok === false && result.reason).toBe(PaymentFailure.Unsupported)
  })

  test('refuses anything that is not a known test number', () => {
    const result = card.charge({ ...CARD, number: '5555555555554444' }, INTENT)
    expect(result.ok === false && result.reason).toBe(PaymentFailure.UnknownInstrument)
  })

  test('surfaces decline and insufficient funds separately', () => {
    expect(card.charge({ ...CARD, number: '4000000000000002' }, INTENT)).toMatchObject({
      reason: PaymentFailure.Declined,
    })
    expect(card.charge({ ...CARD, number: '4000000000009995' }, INTENT)).toMatchObject({
      reason: PaymentFailure.InsufficientFunds,
    })
  })

  test('the same intent yields the same reference, so a retry is not a second charge', () => {
    const first = card.charge(CARD, INTENT)
    const second = card.charge(CARD, INTENT)
    expect(first.ok && second.ok && first.reference).toBe(second.ok ? second.reference : '')
  })
})

describe('bank account', () => {
  const ach = rails.ach

  test('is the rail redemptions pay out over', () => {
    expect(payoutRail).toBe(ach)
    expect(ach.canPayOut).toBe(true)
  })

  test('tokenizing keeps the last four and discards the rest', () => {
    const result = ach.tokenize(BANK)
    expect(result.ok && result.destination.last4).toBe('6789')
    // What we store must not be enough to move money on its own
    expect(result.ok && result.destination.token).not.toContain('000123456789')
  })

  test('refuses an unknown routing number', () => {
    const result = ach.tokenize({ ...BANK, routingNumber: '021000021' })
    expect(result.ok === false && result.reason).toBe(PaymentFailure.UnknownInstrument)
  })

  test('refuses an unknown account', () => {
    const result = ach.tokenize({ ...BANK, accountNumber: '999999999999' })
    expect(result.ok === false && result.reason).toBe(PaymentFailure.UnknownInstrument)
  })

  test('refuses to pay out nothing', () => {
    const destination = { token: 'bank_6789_0000', last4: '6789' }
    expect(ach.payout(destination, 0, INTENT).ok).toBe(false)
    expect(ach.payout(destination, -100, INTENT).ok).toBe(false)
  })

  test('pays out a real amount', () => {
    expect(ach.payout({ token: 'bank_6789_0000', last4: '6789' }, 1500, INTENT).ok).toBe(true)
  })
})

describe('failure messages', () => {
  test('every reason has one, and none names an internal concept', () => {
    for (const reason of [
      'declined',
      'insufficient_funds',
      'unknown_instrument',
      'unsupported',
    ] as const) {
      const message = describeFailure(reason)
      expect(message.length).toBeGreaterThan(10)
      expect(message).not.toContain('_')
    }
  })
})

describe('who the provider says you are', () => {
  const address = '0xaaaa000000000000000000000000000000000001'

  test('the same wallet is classified the same way every time', () => {
    // Applied on a settled payment, so a retry must not reclassify anyone and
    // move their balance between liability buckets
    expect(rails.card.identify(address)).toEqual(rails.card.identify(address))
  })

  test('every rail agrees, because KYC is about the person not the method', () => {
    expect(rails.card.identify(address)).toEqual(rails.ach.identify(address))
  })

  test('different wallets get different identities', () => {
    const names = new Set(
      Array.from(
        { length: 40 },
        (_, i) => rails.card.identify(`0x${String(i).padStart(40, '0')}`).name,
      ),
    )
    expect(names.size).toBeGreaterThan(10)
  })

  test('both kinds occur, and companies are the minority', () => {
    const types = Array.from(
      { length: 200 },
      (_, i) => rails.card.identify(`0x${String(i).padStart(40, 'a')}`).type,
    )
    const business = types.filter((type) => type === 'business').length
    expect(business).toBeGreaterThan(0)
    expect(business).toBeLessThan(types.length / 2)
  })

  test('a classification is always one of the two the ledger knows', () => {
    for (let i = 0; i < 50; i++) {
      const { type, name } = rails.card.identify(`0x${String(i).padStart(40, 'f')}`)
      expect(['retail', 'business']).toContain(type)
      expect(name.length).toBeGreaterThan(3)
    }
  })
})
