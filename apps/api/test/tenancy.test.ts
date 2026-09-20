// Can a signed-in user reach another signed-in user's data?
//
// The existing authorization tests all ask what happens with no session, which
// is the easy half. The expensive failure is the other half: a real account,
// properly signed in, reading someone else's money. OWASP has ranked broken
// object level authorization first since 2019 because it is invisible in normal
// use, and every one of these endpoints looked fine when driven by one user.
//
// Sessions are written straight into the store rather than driven through a
// passkey, which is not something a test can hold.
import { afterAll, describe, expect, test } from 'bun:test'
import { assertDisposableDatabase, createDatabase, kvEntries, users } from '@acme/db'
import { eq, inArray } from 'drizzle-orm'

const api = process.env.TEST_API_URL ?? 'http://localhost:8787'

// Its own client ip, so a suite that exhausts a limit on purpose does not spend
// another suite's budget. The limiter keys on x-forwarded-for, and shadowing
// fetch here covers every call in the file.
const CLIENT_IP = '10.9.0.4'
const fetch = (input: string | URL | Request, init: RequestInit = {}) =>
  globalThis.fetch(input, {
    ...init,
    headers: { ...(init.headers as Record<string, string>), 'x-forwarded-for': CLIENT_IP },
  })

const databaseUrl =
  process.env.TEST_DATABASE_URL ??
  process.env.DATABASE_URL ??
  'postgres://acme:acme@localhost:5432/acme_test'

assertDisposableDatabase(databaseUrl)
const { db, sql: pg } = createDatabase(databaseUrl, { max: 2 })

// Distinct per run, so a shared database cannot let one run read another's rows
const tag = Math.floor(Math.random() * 0xffff)
  .toString(16)
  .padStart(4, '0')
const ALICE = `0x${'a1'.repeat(18)}${tag}`
const MALLORY = `0x${'b2'.repeat(18)}${tag}`

// Fixed, because the api under test reads its admin list from the environment
// before any of this runs, so it cannot be told about a per-run address. The
// row is shared between runs and only ever read.
const ADMIN = `0x${'ad'.repeat(20)}`

const tokens: Record<string, string> = {}

async function signIn(address: string): Promise<string> {
  const token = `${crypto.randomUUID().replace(/-/g, '')}${crypto.randomUUID().replace(/-/g, '')}`
  const now = Math.floor(Date.now() / 1000)
  await db.insert(kvEntries).values({
    key: `session:${token}`,
    value: {
      address,
      chainId: 42431,
      issuedAt: now,
      expiresAt: now + 86_400,
    },
    expiresAt: new Date(Date.now() + 86_400_000),
  })
  return token
}

function as(address: string): { cookie: string } {
  return { cookie: `accounts_auth=${tokens[address]}` }
}

// Set up before the suites are declared, so whether the api under test shares
// this database can be answered before deciding to run them.
await db.insert(users).values([
  { address: ALICE, displayName: 'Alice', accountType: 'retail' },
  { address: MALLORY, displayName: 'Mallory', accountType: 'retail' },
])
await db
  .insert(users)
  .values({ address: ADMIN, displayName: 'Admin', accountType: 'business' })
  .onConflictDoNothing()
tokens[ALICE] = await signIn(ALICE)
tokens[MALLORY] = await signIn(MALLORY)
tokens[ADMIN] = await signIn(ADMIN)

// A session written here is only a session to an api reading the same store.
// Pointed at an api on another database every request is a 401, which would
// read as "access refused" when it means "the test never signed in". Skipping
// is the honest outcome; CI wires both to the same database, so it runs there.
const reachable = await fetch(`${api}/me`, {
  headers: { cookie: `accounts_auth=${tokens[MALLORY]}` },
})
  .then((response) => response.status === 200)
  .catch(() => false)

if (!reachable) {
  console.log(`tenancy: ${api} does not share this database, skipping`)
}

const describeIfSession = process.env.SKIP_SIWE || !reachable ? describe.skip : describe

afterAll(async () => {
  for (const address of [ALICE, MALLORY, ADMIN]) {
    await db.delete(kvEntries).where(eq(kvEntries.key, `session:${tokens[address]}`))
  }
  await db.delete(users).where(inArray(users.address, [ALICE, MALLORY]))
  await pg.end()
})

describeIfSession('one account cannot read another', () => {
  test('the sessions are real, so a negative result means refused and not broken', async () => {
    const response = await fetch(`${api}/me`, { headers: as(MALLORY) })
    expect(response.status).toBe(200)
    expect(((await response.json()) as { address: string }).address.toLowerCase()).toBe(
      MALLORY.toLowerCase(),
    )
  })

  // This answered for any address at all. The defence offered was that balances
  // are public on chain, which is true of the number and not of the endpoint:
  // the same parameter served activity, which carries counterparties.
  test("a balance cannot be read for someone else's address", async () => {
    const response = await fetch(`${api}/balance?address=${ALICE}`, { headers: as(MALLORY) })
    expect(response.status).toBe(403)
  })

  test("activity cannot be read for someone else's address", async () => {
    const response = await fetch(`${api}/activity?address=${ALICE}`, { headers: as(MALLORY) })
    expect(response.status).toBe(403)
  })

  test('asking for your own address is still allowed', async () => {
    for (const path of ['balance', 'activity']) {
      const response = await fetch(`${api}/${path}?address=${MALLORY}`, { headers: as(MALLORY) })
      expect(response.status).toBe(200)
    }
  })

  test('asking for nothing in particular answers about you', async () => {
    const response = await fetch(`${api}/balance`, { headers: as(MALLORY) })
    const body = (await response.json()) as { address: string }
    expect(body.address.toLowerCase()).toBe(MALLORY.toLowerCase())
  })

  // Case differs from what is stored, which is the shape a check comparing raw
  // strings would let through
  test('a different casing of the same trick is refused too', async () => {
    const response = await fetch(
      `${api}/balance?address=${ALICE.toUpperCase().replace('0X', '0x')}`,
      {
        headers: as(MALLORY),
      },
    )
    expect(response.status).toBe(403)
  })

  // Nothing in the admin pages reads one person's activity: they are
  // aggregates. A capability nothing uses is one that only ever gets used by
  // mistake, so an admin is refused here like everybody else.
  test('not even an admin reads another account through this endpoint', async () => {
    const response = await fetch(`${api}/balance?address=${ALICE}`, { headers: as(ADMIN) })
    expect(response.status).toBe(403)
  })

  // 503 when the api under test has no token deployed, which is how CI runs it.
  // Either way it is not the 403 an ordinary account gets, which is the point.
  test('an admin still reads the aggregates', async () => {
    const response = await fetch(`${api}/admin/liabilities`, { headers: as(ADMIN) })
    expect([200, 503]).toContain(response.status)
  })

  test('the admin pages refuse an ordinary account', async () => {
    for (const path of [
      '/admin/liabilities',
      '/admin/reconcile',
      '/admin/unattributed',
      '/admin/float',
    ]) {
      const response = await fetch(`${api}${path}`, { headers: as(MALLORY) })
      expect(response.status).toBe(403)
    }
  })
})

describeIfSession('what a response is allowed to say', () => {
  test('no internal row id is returned for the account', async () => {
    const response = await fetch(`${api}/me`, { headers: as(MALLORY) })
    const body = (await response.json()) as { profile: Record<string, unknown> }
    // The users table primary key. Nothing read it, and an identifier that
    // leaves the server invites being accepted back as one.
    expect(body.profile).not.toHaveProperty('id')
  })

  // The onchain memo is encrypted so an observer cannot join a transfer to the
  // ledger row that authorized it. Returning the intent id in activity handed
  // that join to anyone who could read the response.
  test('activity names no intent', async () => {
    const response = await fetch(`${api}/activity`, { headers: as(MALLORY) })
    const body = (await response.json()) as { activity: Record<string, unknown>[] }
    for (const row of body.activity) {
      expect(row).not.toHaveProperty('intentId')
      expect(row).not.toHaveProperty('memo')
    }
  })

  test('a redemption is named by what it is, not by which row it settles', async () => {
    const response = await fetch(`${api}/activity`, { headers: as(MALLORY) })
    const body = (await response.json()) as { activity: { kind: string }[] }
    for (const row of body.activity) {
      expect(['mint', 'burn', 'transfer', 'fee', 'redemption']).toContain(row.kind)
    }
  })

  // What ACME holds to pay the network with, and how many fees it has covered.
  // An ordinary account has no business knowing either.
  test('what the token costs to run is admin only', async () => {
    const response = await fetch(`${api}/admin/float`, { headers: as(MALLORY) })
    expect(response.status).toBe(403)
    expect(await response.text()).not.toContain('pathUSD')
  })

  // A chain balance arrives as `{ amount }`, not as a bigint. Asserting the
  // type instead of reading the field shipped "[object Object]" to the page,
  // where it crashed on BigInt(). Every number here leaves as a decimal string.
  test('what the token costs to run is a number, not an object', async () => {
    const response = await fetch(`${api}/admin/float`, { headers: as(ADMIN) })
    expect(response.status).toBe(200)

    const body = (await response.json()) as { accounts: { balance: string }[] }
    for (const account of body.accounts) {
      expect(account.balance).toMatch(/^\d+$/)
      expect(() => BigInt(account.balance)).not.toThrow()
    }
  })

  // Postgres compares a uuid column against a uuid and rejects anything else
  // with an error, so an id from a path reached the driver and came back a 500
  // carrying its message. Found by throwing hostile input at every parameter.
  test.each(['NaN', 'null', '-1', '1e309', "1' or 1=1--", '<script>alert(1)</script>'])(
    'a malformed intent id is not found, not a server error: %p',
    async (id) => {
      for (const kind of ['onramp', 'offramp']) {
        const response = await fetch(`${api}/${kind}/${encodeURIComponent(id)}`, {
          headers: as(MALLORY),
        })
        expect(response.status).toBe(404)
        expect(await response.text()).not.toContain('invalid input syntax')
      }
    },
  )

  test('a well-formed id that is not yours is also just not found', async () => {
    const response = await fetch(`${api}/onramp/${crypto.randomUUID()}`, { headers: as(MALLORY) })
    expect(response.status).toBe(404)
  })

  test('a redemption never returns the bank details it pays out to', async () => {
    const response = await fetch(`${api}/offramps`, { headers: as(MALLORY) })
    const body = (await response.json()) as { offramps: Record<string, unknown>[] }
    for (const row of body.offramps) {
      for (const field of ['payoutToken', 'payoutLast4', 'senderAddress', 'userId']) {
        expect(row).not.toHaveProperty(field)
      }
    }
  })
})
