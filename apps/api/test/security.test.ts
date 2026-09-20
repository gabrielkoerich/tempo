// The findings from the audit, pinned so they cannot come back.
//
// Each of these was true of the deployed api at the time of the audit: every
// route was unmetered, no security header was set, and two reads answered for
// any address with no session at all.
import { describe, expect, test } from 'bun:test'
import { Secp256k1 } from 'ox'
import { Account } from 'viem/tempo'

const api = process.env.TEST_API_URL ?? 'http://localhost:8787'

// Its own client ip, so a suite that exhausts a limit on purpose does not spend
// another suite's budget. The limiter keys on x-forwarded-for, and shadowing
// fetch here covers every call in the file.
const CLIENT_IP = '10.9.0.2'
const fetch = (input: string | URL | Request, init: RequestInit = {}) =>
  globalThis.fetch(input, {
    ...init,
    headers: { ...(init.headers as Record<string, string>), 'x-forwarded-for': CLIENT_IP },
  })
const describeIfApi = process.env.SKIP_SIWE ? describe.skip : describe

// The limiter counts per session, falling back to the client address. These
// tests exhaust a limit on purpose, so they carry their own session key and
// consume their own bucket instead of the one every other test file shares.
// The value is not a valid session: it is refused by auth and counted by the
// limiter, which is exactly the separation wanted.
const ownBucket = { cookie: `accounts_auth=${'test'.repeat(8)}${Date.now()}` }

describeIfApi('security headers', () => {
  test('the api cannot be framed', async () => {
    // A payments app that can be embedded is one whose Cash out button can be
    // clicked by someone else's page
    const response = await fetch(`${api}/config`)
    expect(response.headers.get('x-frame-options')).toBe('DENY')
    expect(response.headers.get('content-security-policy')).toContain("frame-ancestors 'none'")
  })

  test('content types are not sniffed', async () => {
    const response = await fetch(`${api}/config`)
    expect(response.headers.get('x-content-type-options')).toBe('nosniff')
  })

  test('referrers do not leak a path to another origin', async () => {
    const response = await fetch(`${api}/config`)
    expect(response.headers.get('referrer-policy')).toBe('strict-origin-when-cross-origin')
  })

  test('the headers are on error responses too, not only on success', async () => {
    // An error path that drops them is the path an attacker will look for
    const response = await fetch(`${api}/me`)
    expect(response.status).toBe(401)
    expect(response.headers.get('x-frame-options')).toBe('DENY')
  })
})

describeIfApi('authorization on reads', () => {
  test('a balance cannot be read without a session', async () => {
    // This answered for any address, unauthenticated, which made us a free
    // indexer for anyone who wanted one
    const response = await fetch(`${api}/balance?address=0x${'11'.repeat(20)}`)
    expect(response.status).toBe(401)
  })

  test('activity cannot be read without a session', async () => {
    const response = await fetch(`${api}/activity?address=0x${'11'.repeat(20)}`)
    expect(response.status).toBe(401)
  })

  test('admin routes refuse a caller with no session', async () => {
    for (const path of ['/admin/liabilities', '/admin/reconcile', '/admin/unattributed']) {
      const response = await fetch(`${api}${path}`)
      expect(response.status).toBe(401)
    }
  })

  test("another user's intent is not readable by id", async () => {
    // Object level authorization, the risk OWASP has ranked first since 2019
    const response = await fetch(`${api}/onramp/${crypto.randomUUID()}`)
    expect(response.status).toBe(401)
  })
})

describeIfApi('rate limits', () => {
  // Bursts, so the window cannot expire mid-run and hide the limit
  test('sign-in attempts are capped', async () => {
    // The cheapest thing to brute force and the most valuable to land
    const responses = await Promise.all(
      Array.from({ length: 120 }, () =>
        fetch(`${api}/auth/challenge`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...ownBucket },
          body: JSON.stringify({ address: `0x${'11'.repeat(20)}`, chainId: 42431 }),
        }),
      ),
    )
    const refused = responses.filter((response) => response.status === 429)
    expect(refused.length).toBeGreaterThan(0)
    // A client told to back off can only do so if it is told when
    expect(Number(refused[0]?.headers.get('retry-after'))).toBeGreaterThanOrEqual(0)
  })

  test('a refusal is a 429, not a 500 or a silent drop', async () => {
    const responses = await Promise.all(
      Array.from({ length: 120 }, () =>
        fetch(`${api}/auth/challenge`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...ownBucket },
          body: JSON.stringify({ address: `0x${'22'.repeat(20)}`, chainId: 42431 }),
        }),
      ),
    )
    for (const response of responses) {
      expect([200, 400, 429]).toContain(response.status)
    }
    expect(responses.some((response) => response.status === 429)).toBe(true)
  })
})

describeIfApi('session lifetime', () => {
  test('an idle session is closed, not merely refused', async () => {
    // A session cannot move money, since no access key is issued and every
    // transfer needs a fresh passkey. It can read a balance and a history,
    // which is a day of exposure on a shared computer without this.
    const account = Account.fromSecp256k1(Secp256k1.randomPrivateKey())

    const issued = await (
      await fetch(`${api}/auth/challenge`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ address: account.address, chainId: 42431 }),
      })
    ).json()
    const signature = await account.signMessage({ message: issued.message })
    const verified = await fetch(`${api}/auth`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ address: account.address, message: issued.message, signature }),
    })
    const cookie = verified.headers.get('set-cookie')?.split(';')[0]
    expect(cookie).toBeTruthy()

    // Live immediately
    const fresh = await fetch(`${api}/me`, { headers: { cookie: cookie as string } })
    expect(fresh.status).toBe(200)

    // The compose api sets SESSION_IDLE_MS to four seconds
    await Bun.sleep(5000)

    const stale = await fetch(`${api}/me`, { headers: { cookie: cookie as string } })
    expect(stale.status).toBe(401)

    // And it stays closed: refusing one request while the session lives on
    // would leave it usable again on the next call
    const again = await fetch(`${api}/me`, { headers: { cookie: cookie as string } })
    expect(again.status).toBe(401)
  }, 20_000)
})
