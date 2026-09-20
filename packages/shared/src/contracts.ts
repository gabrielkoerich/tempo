import type { Instrument, RailId } from './payments.js'

// Named once, because declaring them twice let the api read `body.instrument`
// while the client sent `card`. Both compiled, both passed, both failed in the
// browser. Here a mismatch is a type error instead.

export type CreateOnrampRequest = {
  // Client-generated, so a retry is the same intent rather than a second charge
  id: string
  amountCents: number
  method: RailId
  // Whatever the chosen rail asks for. The rail validates its own fields.
  instrument: Instrument
}

export type CreateOfframpRequest = {
  id: string
  // Base units, as a string, because the amount exceeds a safe float
  amount: string
  // Where the dollars go. Tokenized on arrival, never stored as given.
  bank: Instrument
}

export type PaymentMethod = {
  id: RailId
  label: string
  canCharge: boolean
  canPayOut: boolean
  // The values the stub accepts, so the form can offer them rather than
  // expecting anyone to know them
  testValues: Readonly<Record<string, readonly string[] | string>>
}

export type PaymentMethodsResponse = { methods: PaymentMethod[] }
