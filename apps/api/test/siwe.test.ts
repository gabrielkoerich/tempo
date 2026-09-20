// Sign-in, end to end against the running api.
//
// This existed as three separate assumptions and no test, and all three were
// wrong at once: the challenge carries a zero-address placeholder rather than
// the caller's address, verification demands the message back byte for byte,
// and the address travels as its own field. The result was a user who could
// connect a wallet and never get a session, with "not signed in" as the only
// clue.
//
// A local secp256k1 key stands in for the passkey. The wallet signs with
// WebAuthn and this signs with ECDSA, but both arrive at the same endpoint and
// the same recovery, so the contract this covers is the one that broke.
import { describe, expect, test } from 'bun:test'
import { Secp256k1 } from 'ox'
import { Account } from 'viem/tempo'

const api = process.env.TEST_API_URL ?? 'http://localhost:8787'

// Its own client ip, so a suite that exhausts a limit on purpose does not spend
// another suite's budget. The limiter keys on x-forwarded-for, and shadowing
// fetch here covers every call in the file.
const CLIENT_IP = '10.9.0.3'
const fetch = (input: string | URL | Request, init: RequestInit = {}) =>
  globalThis.fetch(input, {
    ...init,
    headers: { ...(init.headers as Record<string, string>), 'x-forwarded-for': CLIENT_IP },
  })
const chainId = 42431

const account = Account.fromSecp256k1(Secp256k1.randomPrivateKey())

// Retries a rate-limited request instead of failing on it.
//
// The security suite deliberately exhausts the sign-in limit, and test files
// share one api. Backing off is what a real client does when told to, and it
// keeps these tests measuring authentication rather than test ordering.
async function post(path: string, body: unknown): Promise<Response> {
  for (let attempt = 0; attempt < 4; attempt++) {
    const response = await fetch(`${api}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    if (response.status !== 429) {
      return response
    }
    await Bun.sleep(400)
  }
  throw new Error(`still rate limited after retries: ${path}`)
}

async function challenge(address: string) {
  const response = await post('/auth/challenge', { address, chainId })
  return { status: response.status, body: (await response.json()) as { message: string } }
}

// Verification is a POST to the base path. Only challenge and logout are
// suffixed, which is why posting to /auth/verify returned 404 and every
// negative test below passed for the wrong reason.
async function verify(body: Record<string, unknown>) {
  const response = await post('/auth', body)
  // 404 is never an acceptable rejection here. Every negative test below once
  // passed against a route that did not exist, which proved nothing at all.
  expect(response.status).not.toBe(404)
  return { status: response.status, cookie: response.headers.get('set-cookie') }
}

// Needs the api running. CI has no api process, so it opts out rather than
// failing on an empty port and teaching everyone to ignore a red test.
const describeIfApi = process.env.SKIP_SIWE ? describe.skip : describe

describeIfApi('sign in with Tempo', () => {
  test('a signed challenge is accepted and returns a session', async () => {
    const issued = await challenge(account.address)
    expect(issued.status).toBe(200)

    const signature = await account.signMessage({ message: issued.body.message })
    const result = await verify({
      address: account.address,
      message: issued.body.message,
      signature,
    })

    expect(result.status).toBe(200)
    expect(result.cookie).toContain('HttpOnly')
  })

  test('the challenge names the zero address, not the caller', async () => {
    // Not a quirk to work around. The placeholder is what makes the byte
    // comparison on the way back meaningful, so a client that helpfully
    // substitutes the real address breaks its own sign-in.
    const issued = await challenge(account.address)
    expect(issued.body.message).toContain(`0x${'0'.repeat(40)}`)
    expect(issued.body.message).not.toContain(account.address)
  })

  test('omitting the address is refused', async () => {
    // The exact shape we were sending. It never reached signature checking.
    const issued = await challenge(account.address)
    const signature = await account.signMessage({ message: issued.body.message })
    const result = await verify({ message: issued.body.message, signature })
    expect(result.status).toBeGreaterThanOrEqual(400)
  })

  test('editing the message invalidates it, even with a valid signature', async () => {
    const issued = await challenge(account.address)
    const tampered = issued.body.message.replace(`0x${'0'.repeat(40)}`, account.address)
    const signature = await account.signMessage({ message: tampered })
    const result = await verify({ address: account.address, message: tampered, signature })
    expect(result.status).toBeGreaterThanOrEqual(400)
  })

  test('another wallet cannot claim a challenge it did not sign', async () => {
    const stranger = Account.fromSecp256k1(Secp256k1.randomPrivateKey())
    const issued = await challenge(account.address)
    const signature = await stranger.signMessage({ message: issued.body.message })
    const result = await verify({
      address: account.address,
      message: issued.body.message,
      signature,
    })
    expect(result.status).toBeGreaterThanOrEqual(400)
  })

  test('a challenge is single use', async () => {
    const issued = await challenge(account.address)
    const signature = await account.signMessage({ message: issued.body.message })
    const body = { address: account.address, message: issued.body.message, signature }
    expect((await verify(body)).status).toBe(200)
    expect((await verify(body)).status).toBeGreaterThanOrEqual(400)
  })
})
