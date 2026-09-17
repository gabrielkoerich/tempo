// What the session store is allowed to hold.
//
// The schema once claimed this table carried the credentialId to publicKey
// mapping, which would have made it irreplaceable. It does not: Tempo Wallet
// owns the passkey, `Handler.webAuthn` is never mounted, and sign-in recovers
// the address from a SIWE signature. Everything here expires.
//
// That claim was load-bearing in two design documents before anyone checked,
// so it is asserted rather than described.
import { afterAll, describe, expect, test } from 'bun:test'
import { assertDisposableDatabase, createDatabase, kvEntries } from '@acme/db'
import { isNull, sql } from 'drizzle-orm'

const databaseUrl =
  process.env.TEST_DATABASE_URL ??
  process.env.DATABASE_URL ??
  'postgres://acme:acme@localhost:5432/acme_test'

assertDisposableDatabase(databaseUrl)
const { db, sql: pg } = createDatabase(databaseUrl, { max: 2 })

afterAll(() => pg.end())

describe('the session store is disposable', () => {
  test('every row carries an expiry, so nothing here outlives its purpose', async () => {
    const forever = await db
      .select({ key: kvEntries.key })
      .from(kvEntries)
      .where(isNull(kvEntries.expiresAt))
    // A row with no expiry is either a bug or something that does not belong
    expect(forever.map((row) => row.key)).toEqual([])
  })

  test('no key looks like credential material', async () => {
    const rows = await db.select({ key: kvEntries.key }).from(kvEntries)
    for (const { key } of rows) {
      expect(key).not.toMatch(/credential|pubkey|publickey|passkey/i)
    }
  })

  test('the prefixes are the three we know about', async () => {
    const rows = await db
      .select({ prefix: sql<string>`split_part(${kvEntries.key}, ':', 1)` })
      .from(kvEntries)
      .groupBy(sql`1`)
    for (const { prefix } of rows) {
      expect(['challenge', 'session', 'seen']).toContain(prefix)
    }
  })
})

describe('nothing in the codebase registers a credential', () => {
  test('the webauthn handler is not mounted', async () => {
    const source = await Bun.file('apps/api/src/app.ts').text()
    expect(source).not.toContain('Handler.webAuthn')
  })

  test('sign-in is SIWE, which recovers the address from a signature', async () => {
    const source = await Bun.file('apps/api/src/app.ts').text()
    expect(source).toContain('Handler.auth')
  })
})
