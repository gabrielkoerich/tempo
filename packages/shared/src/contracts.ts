import type { Instrument, RailId } from './payments.js'

// The shapes that cross the network, named once.
//
// Both sides used to declare these separately: the api read `body.instrument`
// while the web client sent `card`, and the api answered `{ methods }` while the
// client read `.testCards`. Both compiled, both passed every test, and both
// failed in the browser, because nothing compared one declaration against the
// other.
//
// Declaring them here makes a mismatch a type error at the point of the change
// rather than a runtime error in front of a user. It is the cheapest form of
// contract test: no request is made, and the compiler cannot forget to run it.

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
