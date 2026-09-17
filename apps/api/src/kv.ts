import { type Database, kvEntries } from '@acme/db'
import type { Kv } from 'accounts/server'
import { and, eq, gt, isNull, or, sql } from 'drizzle-orm'

// Postgres-backed key-value store for the Tempo Accounts SDK.
//
// This holds WebAuthn challenges, sessions, and, the part that matters, the
// credentialId -> publicKey mapping. A passkey stores only its credential id on
// the device, and an account's address is derived from its public key, so if
// this table is lost every wallet becomes unreachable. It is durable state, not
// a cache.
//
// `take` is implemented with DELETE ... RETURNING, which is linearizable in
// Postgres. The SDK requires that for one-time-consume semantics on challenge
// nonces: exactly one concurrent caller may observe a given challenge, or the
// ceremony is replayable.
export function postgresKv(db: Database): Kv.Kv {
  const live = () => or(isNull(kvEntries.expiresAt), gt(kvEntries.expiresAt, new Date()))

  const expiry = (options?: { ttl?: number | undefined }) =>
    options?.ttl ? new Date(Date.now() + options.ttl * 1000) : null

  return {
    async get<value = unknown>(key: string) {
      const row = await db.query.kvEntries.findFirst({
        columns: { value: true },
        where: and(eq(kvEntries.key, key), live()),
      })
      return row?.value as value | undefined
    },

    async set(key, value, options) {
      const expiresAt = expiry(options)
      await db
        .insert(kvEntries)
        .values({ key, value, expiresAt })
        .onConflictDoUpdate({ target: kvEntries.key, set: { value, expiresAt } })
    },

    async delete(key) {
      await db.delete(kvEntries).where(eq(kvEntries.key, key))
    },

    // Atomic create-if-absent. An expired row is not a live row, so it may be
    // replaced; a live one must not be. `ON CONFLICT ... WHERE` lets Postgres
    // decide that rather than a read-then-write race in application code.
    async create(key, value, options) {
      const expiresAt = expiry(options)
      const rows = await db
        .insert(kvEntries)
        .values({ key, value, expiresAt })
        .onConflictDoUpdate({
          target: kvEntries.key,
          set: { value, expiresAt },
          // `and()` is typed as possibly undefined; a single predicate keeps the
          // required `where` well-typed under exactOptionalPropertyTypes.
          where: sql`${kvEntries.expiresAt} is not null and ${kvEntries.expiresAt} < now()`,
        })
        .returning({ key: kvEntries.key })
      return rows.length > 0
    },

    // Atomic read-and-delete: exactly one caller sees the value
    async take<value = unknown>(key: string) {
      const rows = await db
        .delete(kvEntries)
        .where(and(eq(kvEntries.key, key), live()))
        .returning({ value: kvEntries.value })
      return rows[0]?.value as value | undefined
    },
  }
}
