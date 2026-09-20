import { and, isNotNull, lt } from 'drizzle-orm'
import { drizzle, type PostgresJsDatabase } from 'drizzle-orm/postgres-js'
import postgres, { type Sql } from 'postgres'
import * as schema from './schema.js'

export * from './changes.js'
export * from './lock.js'
export * from './schema.js'
export { schema }

export type Database = DatabaseHandle['db']

export type DatabaseHandle = {
  db: PostgresJsDatabase<typeof schema>
  sql: Sql
}

export function createDatabase(url: string, options?: { max?: number }): DatabaseHandle {
  const sql = postgres(url, {
    max: options?.max ?? 10,
    // Amounts are numeric(78,0); postgres.js must not coerce them to Number
    types: {
      bigint: postgres.BigInt,
    },
    onnotice: () => {},
  })
  return { db: drizzle(sql, { schema }), sql }
}

// Refuse to operate on a database that is not meant for throwaway data.
//
// Tests insert intent rows in states a live worker claims, `payment_authorized`
// is a standing instruction to mint. Pointed at the live database, a running
// worker acts on those fixtures for real. That happened once: a test wrote an
// onramp for a fabricated address, the worker minted 1 AcmeUSD to it, and the
// test's own cleanup removed the intent. The tokens are stranded at an address
// with no private key, and the supply is inflated permanently.
//
// Hence a guard rather than a convention. It is cheap and the failure is not.
export function assertDisposableDatabase(url: string): void {
  const name = url.split('/').pop()?.split('?')[0] ?? ''
  const disposable = /(^|[_-])(test|e2e|tmp|scratch)$/.test(name)
  if (!disposable) {
    throw new Error(
      `refusing to use database "${name}" for throwaway data: ` +
        'point TEST_DATABASE_URL at a disposable database (e.g. acme_test)',
    )
  }
}

// Rate limit rows outlive their window, since nothing reads one once the window
// has moved on. Collected on a timer by the worker rather than by a delete on
// every request, which would put a write in front of every read.
export async function collectExpiredRateLimits(db: Database): Promise<number> {
  const rows = await db
    .delete(schema.rateLimits)
    .where(lt(schema.rateLimits.expiresAt, new Date()))
    .returning({ key: schema.rateLimits.key })
  return rows.length
}

// Expired sessions and challenges. The comment on the old copy of this said
// "called periodically", and nothing called it: 94% of the table was expired
// rows after two days. Correctness never depended on it, which is why it went
// unnoticed, and the table grew without bound anyway.
export async function collectExpiredKv(db: Database): Promise<number> {
  const rows = await db
    .delete(schema.kvEntries)
    .where(and(isNotNull(schema.kvEntries.expiresAt), lt(schema.kvEntries.expiresAt, new Date())))
    .returning({ key: schema.kvEntries.key })
  return rows.length
}
