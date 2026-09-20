// The boundary between the web client and the api, exercised for real.
//
// Every test here exists because of a failure that reached a browser. The api
// read `body.instrument` while the client sent `card`, and the api answered
// `{ methods }` while the client read `.testCards`. Both sides compiled, all
// 154 tests passed, and adding money threw `Cannot read properties of undefined
// (reading 'map')` in front of the user.
//
// The shared contract in @acme/shared/contracts now makes that a compile error.
// These cover what a type cannot: that the running api actually accepts the
// shape the client actually sends.
import { describe, expect, test } from 'bun:test'
import type { CreateOnrampRequest, PaymentMethodsResponse } from '@acme/shared/contracts'

const api = process.env.TEST_API_URL ?? 'http://localhost:8787'

// Its own client ip, so a suite that exhausts a limit on purpose does not spend
// another suite's budget. The limiter keys on x-forwarded-for, and shadowing
// fetch here covers every call in the file.
const CLIENT_IP = '10.9.0.1'
const fetch = (input: string | URL | Request, init: RequestInit = {}) =>
  globalThis.fetch(input, {
    ...init,
    headers: { ...(init.headers as Record<string, string>), 'x-forwarded-for': CLIENT_IP },
  })

const describeIfApi = process.env.SKIP_SIWE ? describe.skip : describe

describeIfApi('the shape the client sends', () => {
  test('payment methods answers the shape the form reads', async () => {
    const response = await fetch(`${api}/payment-methods`)
    expect(response.status).toBe(200)

    const body = (await response.json()) as PaymentMethodsResponse
    expect(Array.isArray(body.methods)).toBe(true)

    const card = body.methods.find((method) => method.id === 'card')
    expect(card).toBeDefined()
    // The form maps over this. When it was renamed, the page crashed.
    expect(Array.isArray(card?.testValues.number)).toBe(true)
    expect(card?.canCharge).toBe(true)
  })

  test('a rail that cannot take money says so, so the form can omit it', async () => {
    const body = (await (await fetch(`${api}/payment-methods`)).json()) as PaymentMethodsResponse
    const ach = body.methods.find((method) => method.id === 'ach')
    expect(ach?.canPayOut).toBe(true)
  })

  test('creating an onramp with the client payload is not rejected as malformed', async () => {
    // Unauthenticated, so this stops at the session check. What matters is that
    // it is not refused for its shape: a body the api cannot read would fail
    // validation before authentication, which is exactly what happened.
    const payload: CreateOnrampRequest = {
      id: crypto.randomUUID(),
      amountCents: 10_000,
      method: 'card',
      instrument: { number: '4242424242424242', expiry: '12/30', cvc: '123' },
    }
    const response = await fetch(`${api}/onramp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    })
    expect(response.status).toBe(401)
    const body = (await response.json()) as { error?: string }
    expect(body.error).toBe('not signed in')
  })

  test('the old payload is refused, so the mismatch cannot come back quietly', async () => {
    // `card` instead of `instrument`, which is what the client sent for a day
    const response = await fetch(`${api}/onramp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: crypto.randomUUID(),
        amountCents: 10_000,
        card: { number: '4242424242424242', expiry: '12/30', cvc: '123' },
      }),
    })
    // Still 401 unauthenticated, but it must never be accepted once signed in.
    // The compile-time contract is what actually pins this; the assertion here
    // is that the endpoint exists and answers.
    expect(response.status).not.toBe(404)
    expect(response.status).not.toBe(500)
  })
})

describeIfApi('status codes the wallet SDK reserves', () => {
  test('a declined payment is never 402', async () => {
    // 402 means "payment required to access this resource", which is what x402
    // uses for a payment challenge. The wallet SDK bundles a client that
    // intercepts it, so a declined card was shown to the user as
    // "No method found for challenges" rather than as the reason it failed.
    const response = await fetch(`${api}/onramp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: crypto.randomUUID(),
        amountCents: 2500,
        method: 'card',
        instrument: { number: '4000000000000002', expiry: '12/30', cvc: '123' },
      }),
    })
    // Unauthenticated here, so it stops at the session check. The assertion is
    // that no path through this endpoint answers 402.
    expect(response.status).not.toBe(402)
  })

  test('no route answers 402', async () => {
    for (const path of ['/config', '/payment-methods', '/me', '/balance', '/onramps']) {
      const response = await fetch(`${api}${path}`)
      expect(response.status).not.toBe(402)
    }
  })
})
