import type { Sql } from 'postgres'

// Telling a browser that something it is showing has moved.
//
// The signal carries what changed and whose it is, never the change itself.
// Two reasons: a NOTIFY payload caps at 8000 bytes, and pushing data would mean
// authorising every message. A signal only has to reach the right session, and
// the client then makes an ordinary authenticated request for it.
//
// Postgres does the fan-out between processes, which an in-process emitter
// cannot: whichever api machine handled the write is not necessarily the one
// holding that user's stream, and `LISTEN` reaches every machine that has one.
export const CHANGES = 'changes'

// What a client would have to refetch. Named for the query it invalidates
// rather than for the event that caused it, because the client cares about the
// former and knows nothing of the latter.
export type ChangeKind = 'balance' | 'activity' | 'onramps' | 'offramps'

export type Change = {
  // Lowercase hex. The stream only delivers to the session that owns it
  address: string
  kinds: ChangeKind[]
}

export async function publishChange(sql: Sql, change: Change): Promise<void> {
  // Never fatal. A browser that misses this refetches on its own timer, so a
  // failed notify costs latency and never correctness.
  await sql.notify(CHANGES, JSON.stringify(change)).catch(() => {})
}

// Anything that is not a change for exactly one address is dropped. This is
// parsed from a channel any database user could write to, so it is untrusted
// input in the same way a request body is.
export function parseChange(payload: string): Change | null {
  try {
    const raw = JSON.parse(payload) as Partial<Change>
    if (typeof raw.address !== 'string' || !/^0x[0-9a-f]{40}$/.test(raw.address)) {
      return null
    }
    if (!Array.isArray(raw.kinds) || raw.kinds.length === 0) {
      return null
    }
    const allowed: ChangeKind[] = ['balance', 'activity', 'onramps', 'offramps']
    const kinds = raw.kinds.filter((kind): kind is ChangeKind =>
      allowed.includes(kind as ChangeKind),
    )
    return kinds.length > 0 ? { address: raw.address, kinds } : null
  } catch {
    return null
  }
}
