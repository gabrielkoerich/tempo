// Rows that outlive their purpose.
//
// Both of these were written with a comment saying they run periodically, and
// one of them had nothing calling it: 94% of the session table was expired
// rows after two days. Correctness never depended on it, which is exactly why
// nobody noticed.
import { afterEach, describe, expect, test } from 'bun:test'
import {
  assertDisposableDatabase,
  collectExpiredKv,
  collectExpiredRateLimits,
  createDatabase,
  kvEntries,
  rateLimits,
} from '@acme/db'
import { like } from 'drizzle-orm'

const databaseUrl =
  process.env.TEST_DATABASE_URL ??
  process.env.DATABASE_URL ??
  'postgres://acme:acme@localhost:5432/acme_test'

assertDisposableDatabase(databaseUrl)
const { db } = createDatabase(databaseUrl, { max: 2 })

const tag = `collect-test-${Math.floor(Math.random() * 1e6)}`

afterEach(async () => {
  await db.delete(kvEntries).where(like(kvEntries.key, `${tag}%`))
  await db.delete(rateLimits).where(like(rateLimits.key, `${tag}%`))
})

describe('expired sessions and challenges', () => {
  test('are collected', async () => {
    await db.insert(kvEntries).values({
      key: `${tag}:gone`,
      value: {},
      expiresAt: new Date(Date.now() - 60_000),
    })

    expect(await collectExpiredKv(db)).toBeGreaterThan(0)
    const left = await db
      .select()
      .from(kvEntries)
      .where(like(kvEntries.key, `${tag}%`))
    expect(left).toEqual([])
  })

  test('a live one is left alone, since this runs while people are signed in', async () => {
    await db.insert(kvEntries).values({
      key: `${tag}:live`,
      value: {},
      expiresAt: new Date(Date.now() + 600_000),
    })

    await collectExpiredKv(db)
    const left = await db
      .select()
      .from(kvEntries)
      .where(like(kvEntries.key, `${tag}%`))
    expect(left).toHaveLength(1)
  })

  // A row with no expiry would be something that is not a session. Nothing
  // writes one today, and deleting one on a guess would be worse than keeping it
  test('a row with no expiry is never touched', async () => {
    await db.insert(kvEntries).values({ key: `${tag}:forever`, value: {} })

    await collectExpiredKv(db)
    const left = await db
      .select()
      .from(kvEntries)
      .where(like(kvEntries.key, `${tag}%`))
    expect(left).toHaveLength(1)
  })
})

describe('expired rate limit windows', () => {
  test('are collected, and a live window is not', async () => {
    await db.insert(rateLimits).values([
      { key: `${tag}:old`, count: 9, expiresAt: new Date(Date.now() - 60_000) },
      { key: `${tag}:now`, count: 1, expiresAt: new Date(Date.now() + 60_000) },
    ])

    await collectExpiredRateLimits(db)
    const left = await db
      .select()
      .from(rateLimits)
      .where(like(rateLimits.key, `${tag}%`))
    expect(left.map((row) => row.key)).toEqual([`${tag}:now`])
  })
})
