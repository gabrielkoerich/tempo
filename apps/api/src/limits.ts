import { type Database, rateLimits } from '@acme/db'
import { sql } from 'drizzle-orm'
import type { Context, MiddlewareHandler, Next } from 'hono'

// Rate limiting.
//
// OWASP calls this Unrestricted Resource Consumption, and it was the largest
// gap in this API: every route was unmetered, including the ones that take a
// payment, and the relay, which forwards to a node we pay for.
//
// Counted in Postgres so every api machine shares one budget. Per route group,
// because replaying a read is cheap and replaying a payment is not.

type Taken = { ok: boolean; retryAfter: number }

// The window is part of the key, which is what makes this fixed rather than
// sliding and what lets an old row be dropped rather than reset.
//
// Taken as an argument so this is testable without racing a clock. A test that
// slept past a fifty millisecond window passed locally and failed on CI, where
// two requests straddled the boundary and the second was counted in a window
// of its own.
export function windowFor(
  key: string,
  windowMs: number,
  now: number,
): { windowed: string; expiresAt: Date } {
  const windowStart = Math.floor(now / windowMs) * windowMs
  return { windowed: `${key}:${windowStart}`, expiresAt: new Date(windowStart + windowMs) }
}

// One statement, so two machines incrementing at once cannot both read the same
// value and write it back. The insert returns 1 for a new window and the update
// returns the incremented count for an existing one, both without a read first.
async function take(db: Database, key: string, limit: number, windowMs: number): Promise<Taken> {
  const now = Date.now()
  const { windowed, expiresAt } = windowFor(key, windowMs, now)

  const rows = await db
    .insert(rateLimits)
    .values({ key: windowed, count: 1, expiresAt })
    .onConflictDoUpdate({
      target: rateLimits.key,
      set: { count: sql`${rateLimits.count} + 1` },
    })
    .returning({ count: rateLimits.count })

  const count = rows[0]?.count ?? 1
  if (count > limit) {
    return { ok: false, retryAfter: Math.ceil((expiresAt.getTime() - now) / 1000) }
  }
  return { ok: true, retryAfter: 0 }
}

// Who to count against.
// The session when there is one, because a signed-in user is the thing being
// limited and they may share an address with a household or an office. The
// client IP otherwise: Fly's header only on Fly, where its edge sets it, else the
// first X-Forwarded-For entry, which Kamal's proxy rewrites with the real address.
function keyFor(c: Context, scope: string): string {
  const session = c.req.header('cookie')?.match(/accounts_auth=([^;]+)/)?.[1]
  if (session) {
    return `${scope}:s:${session.slice(0, 32)}`
  }
  // off Fly nothing strips fly-client-ip, so trusting it would let a caller pick a fresh identity per request
  const flyIp = process.env.FLY_APP_NAME ? c.req.header('fly-client-ip') : undefined
  const ip = flyIp ?? c.req.header('x-forwarded-for')?.split(',')[0]?.trim()
  return `${scope}:i:${ip ?? 'unknown'}`
}

export function rateLimit(options: {
  db: Database
  scope: string
  limit: number
  windowMs: number
}): MiddlewareHandler {
  return async (c: Context, next: Next) => {
    const { ok, retryAfter } = await take(
      options.db,
      keyFor(c, options.scope),
      options.limit,
      options.windowMs,
    )
    if (!ok) {
      // A plain 429 with Retry-After, so a well-behaved client backs off rather
      // than retrying into the wall
      return c.json({ error: 'Too many requests. Try again shortly.' }, 429, {
        'retry-after': String(retryAfter),
      })
    }
    await next()
    return undefined
  }
}

// Exposed for tests, which would otherwise carry state between cases
export async function resetLimits(db: Database): Promise<void> {
  await db.delete(rateLimits)
}
