import { type Database, rateLimits } from '@acme/db'
import { sql } from 'drizzle-orm'
import type { Context, MiddlewareHandler, Next } from 'hono'

// Rate limiting.
//
// OWASP calls this Unrestricted Resource Consumption, and it was the largest
// gap in this API: every route was unmetered, including the ones that take a
// payment, and the relay, which forwards to a node we pay for.
//
// The count lives in Postgres, so every api machine shares it. In memory each
// process kept its own, and the effective limit multiplied by the number of
// instances; what starts a second instance is load, which is when a limit
// matters.
//
// Limits are per route group rather than global, because the cost of abuse is
// not uniform: replaying a read is cheap, replaying a payment is not.

type Taken = { ok: boolean; retryAfter: number }

// One statement, so two machines incrementing at once cannot both read the same
// value and write it back. The insert returns 1 for a new window and the update
// returns the incremented count for an existing one, both without a read first.
async function take(db: Database, key: string, limit: number, windowMs: number): Promise<Taken> {
  // The window is part of the key, which is what makes this fixed rather than
  // sliding and what lets an old row be dropped rather than reset
  const now = Date.now()
  const windowStart = Math.floor(now / windowMs) * windowMs
  const expiresAt = new Date(windowStart + windowMs)
  const windowed = `${key}:${windowStart}`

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
//
// The session when there is one, because a signed-in user is the thing being
// limited and they may share an address with a household or an office. The
// client IP otherwise, taken from Fly's header rather than a hop-by-hop one
// that any caller can set.
function keyFor(c: Context, scope: string): string {
  const session = c.req.header('cookie')?.match(/accounts_auth=([^;]+)/)?.[1]
  if (session) {
    return `${scope}:s:${session.slice(0, 32)}`
  }
  const ip = c.req.header('fly-client-ip') ?? c.req.header('x-forwarded-for')?.split(',')[0]?.trim()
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
