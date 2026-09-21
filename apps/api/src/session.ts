import { createLogger } from '@acme/shared/log'
import { type Address as Address_, isAddress } from 'viem'

// Who is asking, and what they are allowed to ask about.
// Built once and handed to every route group, so the answer to "is this
// allowed" has one implementation rather than one per route.
const log = createLogger('api')

export type Viewer = {
  currentAddress: (request: Request) => Promise<Address_ | null>
  readableAddress: (request: Request) => Promise<ReadableAddress>
  requireAdmin: (request: Request) => Promise<{ address: Address_ } | Refusal>
}

export type Refusal = { error: string; status: 400 | 401 | 403 }
export type ReadableAddress = { address: string } | Refusal

// The SDK's session is absolute, good for 24 hours however long it sits idle.
// A session alone cannot spend, every transfer needs a fresh passkey, but it
// can read a balance and a history, and a day of that on a shared computer is
// a day too long.
const IDLE_MS = 30 * 60_000
// Recording the timestamp on every request would be a write per call
const SEEN_INTERVAL_MS = 2 * 60_000

type SessionStore = {
  get: <T>(key: string) => Promise<T | undefined>
  set: (key: string, value: unknown, options?: { ttl?: number }) => Promise<unknown>
  delete: (key: string) => Promise<unknown>
}

export function createViewer({
  kv,
  getSession,
  adminAddresses,
  adminOpen = false,
  idleMs = IDLE_MS,
}: {
  kv: SessionStore
  getSession: (request: Request) => Promise<{ address?: string } | undefined>
  adminAddresses: readonly string[]
  // Demo only, the admin page reports the reserve and every balance
  adminOpen?: boolean | undefined
  idleMs?: number | undefined
}): Viewer {
  async function currentAddress(request: Request): Promise<Address_ | null> {
    const session = await getSession(request)
    if (!session?.address) {
      return null
    }

    const token = request.headers.get('cookie')?.match(/accounts_auth=([^;]+)/)?.[1]
    if (token && (await expired(token))) {
      return null
    }

    return session.address.toLowerCase() as Address_
  }

  // Refusing the request is not enough on its own: the session stays valid to
  // the SDK until its absolute expiry, so ending it means deleting the row
  async function expired(token: string): Promise<boolean> {
    const key = `seen:${token}`
    const now = Date.now()
    const last = await kv.get<number>(key)

    if (last !== undefined && now - last > idleMs) {
      // Session row first, marker second. A failure here leaves the marker in
      // place so the next request lands in this branch and retries, instead of
      // reading no marker, treating the session as fresh, and reviving it for
      // the rest of its absolute life.
      try {
        await kv.delete(`session:${token}`)
        await kv.delete(key)
      } catch (error) {
        log.error('failed to close an idle session', { error })
      }
      return true
    }

    if (last === undefined || now - last > SEEN_INTERVAL_MS) {
      // TTL matches the absolute session, so these expire with it
      await kv.set(key, now, { ttl: 24 * 60 * 60 })
    }
    return false
  }

  // Your own address, or nothing. No exemption for admins: the admin pages are
  // aggregates and none of them reads one person's activity
  async function readableAddress(request: Request): Promise<ReadableAddress> {
    const viewer = await currentAddress(request)
    if (!viewer) {
      return { error: 'not signed in', status: 401 }
    }

    const asked = new URL(request.url).searchParams.get('address')
    if (!asked) {
      return { address: viewer }
    }
    if (!isAddress(asked, { strict: false })) {
      return { error: 'invalid address', status: 400 }
    }
    if (asked.toLowerCase() !== viewer) {
      return { error: 'not your account', status: 403 }
    }
    return { address: asked }
  }

  async function requireAdmin(request: Request): Promise<{ address: Address_ } | Refusal> {
    const address = await currentAddress(request)
    if (!address) {
      return { error: 'not signed in', status: 401 }
    }
    if (!adminOpen && !adminAddresses.includes(address.toLowerCase())) {
      return { error: 'not an admin', status: 403 }
    }
    return { address }
  }

  return { currentAddress, readableAddress, requireAdmin }
}
