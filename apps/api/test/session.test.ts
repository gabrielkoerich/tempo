// Who is asking, and what they may ask about.
//
// These used to be reachable only through a running api and a real SIWE
// handshake, which meant the rules were tested at the end of a long wire or not
// at all. Pulled out of the route table they are a function of a store and a
// session lookup, so every branch is reachable directly.
import { describe, expect, test } from 'bun:test'
import { createViewer } from '../src/session.js'

const ALICE = `0x${'a1'.repeat(20)}`
const ADMIN = `0x${'ad'.repeat(20)}`

function fakeStore() {
  const rows = new Map<string, unknown>()
  return {
    rows,
    get: async <T>(key: string) => rows.get(key) as T | undefined,
    set: async (key: string, value: unknown) => rows.set(key, value),
    delete: async (key: string) => rows.delete(key),
  }
}

function request(url: string, cookie?: string): Request {
  return new Request(url, cookie ? { headers: { cookie } } : undefined)
}

function viewerFor(
  address: string | undefined,
  options: { idleMs?: number; store?: ReturnType<typeof fakeStore> } = {},
) {
  const store = options.store ?? fakeStore()
  const viewer = createViewer({
    kv: store,
    getSession: async () => (address ? { address } : undefined),
    adminAddresses: [ADMIN.toLowerCase()],
    ...(options.idleMs === undefined ? {} : { idleMs: options.idleMs }),
  })
  return { viewer, store }
}

describe('who is asking', () => {
  test('no session is nobody', async () => {
    const { viewer } = viewerFor(undefined)
    expect(await viewer.currentAddress(request('http://x/me'))).toBeNull()
  })

  test('an address comes back lowercased, so comparisons hold', async () => {
    const { viewer } = viewerFor(ALICE.toUpperCase().replace('0X', '0x'))
    expect(await viewer.currentAddress(request('http://x/me'))).toBe(
      ALICE.toLowerCase() as `0x${string}`,
    )
  })
})

describe('an idle session closes itself', () => {
  test('a session in use stays open', async () => {
    const { viewer } = viewerFor(ALICE, { idleMs: 60_000 })
    const cookie = 'accounts_auth=tok'
    expect(await viewer.currentAddress(request('http://x/me', cookie))).not.toBeNull()
    expect(await viewer.currentAddress(request('http://x/me', cookie))).not.toBeNull()
  })

  // Refusing the request is not enough on its own: the session stays valid to
  // the SDK until its absolute expiry, so ending it means deleting the row
  test('an idle one is deleted, not merely refused', async () => {
    const store = fakeStore()
    const { viewer } = viewerFor(ALICE, { idleMs: 0, store })
    const cookie = 'accounts_auth=tok'

    await viewer.currentAddress(request('http://x/me', cookie))
    store.rows.set('seen:tok', Date.now() - 60_000)

    expect(await viewer.currentAddress(request('http://x/me', cookie))).toBeNull()
    expect(store.rows.has('session:tok')).toBe(false)
    expect(store.rows.has('seen:tok')).toBe(false)
  })

  test('a request with no cookie is not tracked', async () => {
    const store = fakeStore()
    const { viewer } = viewerFor(ALICE, { store })
    await viewer.currentAddress(request('http://x/me'))
    expect(store.rows.size).toBe(0)
  })
})

// The bug this pins: the session row used to be deleted second, with the
// failure swallowed. A failed delete left no `seen` marker, so the next request
// read the session as fresh and revived it for the rest of its absolute life.
describe('an idle session that will not delete', () => {
  test('stays closed, and the next request tries again', async () => {
    const store = fakeStore()
    const token = 'stubborn'
    store.rows.set(`session:${token}`, { address: ALICE })
    store.rows.set(`seen:${token}`, Date.now() - 60_000)

    let deletes = 0
    store.delete = async (key: string) => {
      deletes++
      if (key.startsWith('session:')) {
        throw new Error('database is down')
      }
      return store.rows.delete(key)
    }

    const { viewer } = viewerFor(ALICE, { idleMs: 1_000, store })
    const cookie = `accounts_auth=${token}`

    // refused, even though the delete failed
    expect(await viewer.currentAddress(request('http://x/me', cookie))).toBeNull()
    // and the marker survived, so this is not a one-shot refusal
    expect(store.rows.has(`seen:${token}`)).toBe(true)

    // the next request lands in the same branch rather than reviving it
    expect(await viewer.currentAddress(request('http://x/me', cookie))).toBeNull()
    expect(deletes).toBeGreaterThan(1)
  })
})

describe('what an account may read', () => {
  test('nothing without a session', async () => {
    const { viewer } = viewerFor(undefined)
    expect(await viewer.readableAddress(request('http://x/balance'))).toEqual({
      error: 'not signed in',
      status: 401,
    })
  })

  test('asking for nothing in particular means yourself', async () => {
    const { viewer } = viewerFor(ALICE)
    expect(await viewer.readableAddress(request('http://x/balance'))).toEqual({
      address: ALICE.toLowerCase(),
    })
  })

  test('naming your own address is allowed', async () => {
    const { viewer } = viewerFor(ALICE)
    const allowed = await viewer.readableAddress(request(`http://x/balance?address=${ALICE}`))
    expect(allowed).toEqual({ address: ALICE })
  })

  test('a different casing of your own address is still yours', async () => {
    const { viewer } = viewerFor(ALICE)
    const shouty = ALICE.toUpperCase().replace('0X', '0x')
    expect('error' in (await viewer.readableAddress(request(`http://x/b?address=${shouty}`)))).toBe(
      false,
    )
  })

  test("someone else's address is refused", async () => {
    const { viewer } = viewerFor(ALICE)
    expect(
      await viewer.readableAddress(request(`http://x/b?address=0x${'b2'.repeat(20)}`)),
    ).toEqual({ error: 'not your account', status: 403 })
  })

  // Nothing in the admin pages reads one person's activity, so an exemption
  // here would be a capability that only ever gets used by mistake
  test('an admin gets no exemption', async () => {
    const { viewer } = viewerFor(ADMIN)
    expect(await viewer.readableAddress(request(`http://x/b?address=${ALICE}`))).toEqual({
      error: 'not your account',
      status: 403,
    })
  })

  test('a malformed address is a bad request, not a refusal', async () => {
    const { viewer } = viewerFor(ALICE)
    expect(await viewer.readableAddress(request('http://x/b?address=nonsense'))).toEqual({
      error: 'invalid address',
      status: 400,
    })
  })
})

describe('the admin pages', () => {
  test('refuse nobody with 401 and an ordinary account with 403', async () => {
    expect(await viewerFor(undefined).viewer.requireAdmin(request('http://x/a'))).toEqual({
      error: 'not signed in',
      status: 401,
    })
    expect(await viewerFor(ALICE).viewer.requireAdmin(request('http://x/a'))).toEqual({
      error: 'not an admin',
      status: 403,
    })
  })

  test('the open switch admits any signed-in wallet, and still refuses nobody', async () => {
    const open = createViewer({
      kv: fakeStore(),
      getSession: async () => ({ address: ALICE }),
      adminAddresses: [],
      adminOpen: true,
    })
    expect('address' in (await open.requireAdmin(request('http://x/a')))).toBe(true)

    // Signed out is still signed out
    const anonymous = createViewer({
      kv: fakeStore(),
      getSession: async () => undefined,
      adminAddresses: [],
      adminOpen: true,
    })
    expect(await anonymous.requireAdmin(request('http://x/a'))).toEqual({
      error: 'not signed in',
      status: 401,
    })
  })

  test('the switch is off unless it is asked for', async () => {
    const closed = createViewer({
      kv: fakeStore(),
      getSession: async () => ({ address: ALICE }),
      adminAddresses: [],
    })
    expect(await closed.requireAdmin(request('http://x/a'))).toEqual({
      error: 'not an admin',
      status: 403,
    })
  })

  test('admit an admin whatever case the list is written in', async () => {
    const viewer = createViewer({
      kv: fakeStore(),
      getSession: async () => ({ address: ADMIN }),
      adminAddresses: [ADMIN.toUpperCase().replace('0X', '0x').toLowerCase()],
    })
    expect('address' in (await viewer.requireAdmin(request('http://x/a')))).toBe(true)
  })
})
