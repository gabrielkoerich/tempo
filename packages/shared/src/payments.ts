// Stubbed USD rails.
//
// The assignment allows USD flows to be simulated, so nothing here moves real
// money. Each rail accepts only well-known test values and refuses everything
// else, so none can be mistaken for, or repurposed as, something that takes real
// payment credentials.
//
// Rails are objects behind one interface rather than a pair of functions per
// method. Adding a third rail should be a new object and a line in the registry,
// not another branch in the onramp and another in the payout.
//
// The interface is asymmetric on purpose, because the real world is. A card can
// take money and cannot send it: a refund reverses a specific earlier charge,
// and a redemption is not a reversal of anything. A bank account can do both.
// `canCharge` and `canPayOut` make that a fact the caller can check, and a
// rejected call returns a typed failure rather than throwing.
//
// Failure paths exist because they have to be testable. A rail that always
// succeeds would let the onramp's error handling go unexercised.

// Named constants rather than bare string unions, so a comparison reads as
// `reason === PaymentFailure.Declined` and a typo is a compile error at the
// point of use rather than a condition that silently never matches.
//
// A frozen object with a derived type, not a class and not a TypeScript `enum`.
// These values cross process boundaries: 'card' is written to the database and
// the failure reason is returned over HTTP. A class would have to be marshalled
// at every one of those edges, and would buy nothing, because a failure reason
// has no behaviour, it is a tag. Keeping the value identical to what travels on
// the wire means there is nothing to convert and nothing to get wrong.
//
// Exhaustiveness comes from `assertNever` in the switch below rather than from
// an instance method, which catches a missing case at compile time.

export const RailId = {
  Card: 'card',
  Ach: 'ach',
} as const
export type RailId = (typeof RailId)[keyof typeof RailId]

export const PaymentFailure = {
  Declined: 'declined',
  InsufficientFunds: 'insufficient_funds',
  // The card number or bank account is not one we accept
  UnknownInstrument: 'unknown_instrument',
  // The rail does not do this at all, for example paying out to a card
  Unsupported: 'unsupported',
} as const
export type PaymentFailure = (typeof PaymentFailure)[keyof typeof PaymentFailure]

export type ChargeResult = { ok: true; reference: string } | { ok: false; reason: PaymentFailure }

export type PayoutResult = { ok: true; reference: string } | { ok: false; reason: PaymentFailure }

// What the user typed. Each rail knows how to read its own shape.
export type Instrument = Record<string, string>

// A destination we can pay to later, with nothing sensitive in it
export type Destination = { token: string; last4: string }

export type TokenizeResult =
  | { ok: true; destination: Destination }
  | { ok: false; reason: PaymentFailure }

// Who the provider says this is.
//
// A ramp does not ask the holder whether they are a person or a company. The
// provider runs KYC and returns the answer, so asking would collect an
// unverified self-declaration in place of something verified.
export type Customer = { name: string; type: 'retail' | 'business' }

export interface PaymentRail {
  readonly id: RailId
  readonly label: string
  // Money in
  readonly canCharge: boolean
  // Money out
  readonly canPayOut: boolean
  // The test values this rail accepts, for the UI to show
  readonly testValues: Readonly<Record<string, readonly string[] | string>>

  charge(instrument: Instrument, intentId: string): ChargeResult
  // The provider's KYC result for a wallet. Stubbed, but derived from the
  // address rather than drawn at random, so the same person is classified the
  // same way on every payment, which is what makes it safe to apply on a retry.
  identify(address: string): Customer
  // Exchange raw details for something storable. Called when a redemption is
  // quoted, so the account number never reaches the database.
  tokenize(instrument: Instrument): TokenizeResult
  payout(destination: Destination, cents: number, intentId: string): PayoutResult
}

const normalize = (value: string): string => value.replace(/[\s-]/g, '')

// Deterministic from the intent, so a retry yields the same reference rather
// than a second movement of money
const reference = (prefix: string, intentId: string): string =>
  `${prefix}_${intentId.replace(/-/g, '').slice(0, 24)}`

const unsupported = { ok: false, reason: PaymentFailure.Unsupported } as const

// Test numbers, following the convention people already know from Stripe
const TEST_CARDS = {
  '4242424242424242': 'approve',
  '4000000000000002': 'decline',
  '4000000000009995': 'insufficient_funds',
} as const

// The ABA test routing number, so the account number alone selects behaviour
const TEST_ROUTING = '110000000'
const TEST_ACCOUNTS = {
  '000123456789': 'accept',
  '000111111116': 'decline',
  '000222222227': 'insufficient_funds',
} as const

const cardRail: PaymentRail = {
  id: RailId.Card,
  label: 'Card',
  canCharge: true,
  canPayOut: false,
  testValues: { number: Object.keys(TEST_CARDS) },

  charge(instrument, intentId) {
    const behaviour = TEST_CARDS[normalize(instrument.number ?? '') as keyof typeof TEST_CARDS]
    if (!behaviour) {
      // Anything that is not a known test number is refused rather than
      // approved, so no real card can ever be "charged" here
      return { ok: false, reason: PaymentFailure.UnknownInstrument }
    }
    if (behaviour === 'decline') {
      return { ok: false, reason: PaymentFailure.Declined }
    }
    if (behaviour === 'insufficient_funds') {
      return { ok: false, reason: PaymentFailure.InsufficientFunds }
    }
    return { ok: true, reference: reference('card', intentId) }
  },

  identify,

  // A card is not a payout destination, so there is nothing to tokenize
  tokenize: () => unsupported,
  payout: () => unsupported,
}

const achRail: PaymentRail = {
  id: RailId.Ach,
  label: 'Bank account',
  canCharge: true,
  canPayOut: true,
  testValues: { routingNumber: TEST_ROUTING, accountNumber: Object.keys(TEST_ACCOUNTS) },

  charge(instrument, intentId) {
    const check = readAccount(instrument)
    if (!check.ok) {
      return check
    }
    // Settles immediately. Real ACH takes days and has no real-time
    // authorization, so this is the shortcut that would have to become real:
    // a pending state, a settlement step, and a return window of sixty days.
    return { ok: true, reference: reference('ach', intentId) }
  },

  tokenize(instrument) {
    const check = readAccount(instrument)
    if (!check.ok) {
      return check
    }
    return {
      ok: true,
      destination: {
        // Stands in for a provider token. The point is that what we store
        // cannot be used to move money by itself.
        token: `bank_${check.account.slice(-4)}_${check.routing.slice(-4)}`,
        last4: check.account.slice(-4),
      },
    }
  },

  identify,

  payout(_destination, cents, intentId) {
    if (cents <= 0) {
      return { ok: false, reason: PaymentFailure.Unsupported }
    }
    return { ok: true, reference: reference('payout', intentId) }
  },
}

// Stand-ins for what a KYC provider would return
const FIRST = ['Ada', 'Grace', 'Alan', 'Katherine', 'Edsger', 'Barbara', 'Tony', 'Radia']
const LAST = ['Lovelace', 'Hopper', 'Turing', 'Johnson', 'Dijkstra', 'Liskov', 'Hoare', 'Perlman']
const COMPANY = [
  'Meridian',
  'Halyard',
  'Northwind',
  'Cobalt',
  'Lantern',
  'Ardent',
  'Quarry',
  'Vellum',
]
const SUFFIX = ['Trading', 'Logistics', 'Holdings', 'Labs', 'Partners', 'Foods', 'Works', 'Freight']

// A stable number from an address, so one wallet always gets one identity
function seed(address: string): number {
  let hash = 2166136261
  for (const character of address.toLowerCase()) {
    hash ^= character.charCodeAt(0)
    hash = Math.imul(hash, 16777619)
  }
  return hash >>> 0
}

function pick<T>(list: readonly T[], value: number): T {
  return list[value % list.length] as T
}

function identify(address: string): Customer {
  const value = seed(address)
  // Roughly one account in four is a company, which is about the mix a consumer
  // ramp sees. Businesses hold more, so the split is worth reporting.
  const business = value % 4 === 0
  return business
    ? {
        name: `${pick(COMPANY, value >>> 3)} ${pick(SUFFIX, value >>> 7)}`,
        type: 'business',
      }
    : {
        name: `${pick(FIRST, value >>> 3)} ${pick(LAST, value >>> 7)}`,
        type: 'retail',
      }
}

type AccountCheck =
  | { ok: true; routing: string; account: string }
  | { ok: false; reason: PaymentFailure }

function readAccount(instrument: Instrument): AccountCheck {
  const routing = normalize(instrument.routingNumber ?? '')
  const account = normalize(instrument.accountNumber ?? '')
  if (routing !== TEST_ROUTING) {
    return { ok: false, reason: PaymentFailure.UnknownInstrument }
  }
  const behaviour = TEST_ACCOUNTS[account as keyof typeof TEST_ACCOUNTS]
  if (!behaviour) {
    return { ok: false, reason: PaymentFailure.UnknownInstrument }
  }
  if (behaviour === 'decline') {
    return { ok: false, reason: PaymentFailure.Declined }
  }
  if (behaviour === 'insufficient_funds') {
    return { ok: false, reason: PaymentFailure.InsufficientFunds }
  }
  return { ok: true, routing, account }
}

export const rails: Readonly<Record<RailId, PaymentRail>> = {
  [RailId.Card]: cardRail,
  [RailId.Ach]: achRail,
}

export function railFor(id: string): PaymentRail | undefined {
  return id === RailId.Card || id === RailId.Ach ? rails[id] : undefined
}

// The rail redemptions pay out over. Exactly one rail can send money, and
// naming it here keeps that from being rediscovered at each call site.
export const payoutRail: PaymentRail = achRail

export function describeFailure(reason: PaymentFailure): string {
  switch (reason) {
    case PaymentFailure.Declined:
      return 'That payment was declined. Try a different method.'
    case PaymentFailure.InsufficientFunds:
      return 'That account has insufficient funds.'
    case PaymentFailure.Unsupported:
      return 'That payment method cannot be used here.'
    case PaymentFailure.UnknownInstrument:
      return 'Use one of the test values shown on the form.'
    default:
      // Adding a reason without a message is a compile error, not a blank
      // screen: `never` only accepts an exhausted union.
      return assertNever(reason)
  }
}

function assertNever(value: never): never {
  throw new Error(`unhandled payment failure: ${String(value)}`)
}
