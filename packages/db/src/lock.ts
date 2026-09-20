import type { Sql } from 'postgres'

// One holder at a time, across machines.
//
// `SKIP LOCKED` covers work that is claimed row by row, but the indexer sweep
// claims nothing: it reads a block range and rewrites it. Two of those
// overlapping would both delete and reinsert the same range.
//
// The lock is session scoped, so it has to be taken and released on one
// connection. `reserve()` takes that connection out of the pool for the
// duration, which is why this cannot just use the pooled handle.
const INDEXER_SWEEP = 4_027_001

// Runs `work` if no one else holds the lock, otherwise returns null.
//
// Never waits. A sweep that is already running is a reason to skip this pass,
// not to queue behind it.
export async function withSweepLock<T>(sql: Sql, work: () => Promise<T>): Promise<T | null> {
  const held = await sql.reserve()
  try {
    const [row] = await held`select pg_try_advisory_lock(${INDEXER_SWEEP}) as ok`
    if (!row?.ok) {
      return null
    }
    try {
      return await work()
    } finally {
      await held`select pg_advisory_unlock(${INDEXER_SWEEP})`
    }
  } finally {
    held.release()
  }
}
