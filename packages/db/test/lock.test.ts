// The guard that makes a second worker safe.
//
// `SKIP LOCKED` protects work claimed row by row. The indexer sweep claims
// nothing, so without this two of them would delete and reinsert the same
// block range at once.
import { afterAll, describe, expect, test } from 'bun:test'
import { assertDisposableDatabase, createDatabase, withSweepLock } from '../src/index.js'

const url = process.env.TEST_DATABASE_URL ?? 'postgres://acme:acme@localhost:5432/acme_test'
assertDisposableDatabase(url)

// Two handles, because a session lock is re-entrant on its own session: one
// pool could hand both callers the same connection and the test would pass
// while proving nothing.
const one = createDatabase(url, { max: 2 })
const two = createDatabase(url, { max: 2 })

afterAll(async () => {
  await one.sql.end()
  await two.sql.end()
})

describe('the sweep lock', () => {
  test('the first holder runs', async () => {
    expect(await withSweepLock(one.sql, async () => 'ran')).toBe('ran')
  })

  test('a second holder is refused while the first works, and does not queue', async () => {
    let secondSaw: string | null = 'not attempted'
    const first = withSweepLock(one.sql, async () => {
      secondSaw = await withSweepLock(two.sql, async () => 'ran anyway')
      return 'first'
    })
    expect(await first).toBe('first')
    expect(secondSaw).toBeNull()
  })

  test('it is released, so the next pass can take it', async () => {
    expect(await withSweepLock(two.sql, async () => 'ran')).toBe('ran')
  })

  test('a throwing pass still releases it', async () => {
    await expect(
      withSweepLock(one.sql, async () => {
        throw new Error('sweep failed')
      }),
    ).rejects.toThrow('sweep failed')
    expect(await withSweepLock(two.sql, async () => 'ran')).toBe('ran')
  })
})
