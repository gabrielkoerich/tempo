import { describe, expect, test } from 'bun:test'
import { randomUUIDv7 } from 'bun'
import { decodeMemo, EMPTY_MEMO, encodeMemo, memoKeys } from '../src/memo.js'

const keys = memoKeys('test-secret-that-is-long-enough-to-pass')
const other = memoKeys('a-completely-different-secret-of-length')

describe('memo codec', () => {
  test('round-trips a UUID through a bytes32 memo', () => {
    for (let i = 0; i < 100; i++) {
      const id = crypto.randomUUID()
      expect(decodeMemo(encodeMemo(id, keys), keys)).toBe(id)
    }
  })

  test('round-trips v7 UUIDs, which is what intents use', () => {
    const id = randomUUIDv7()
    expect(decodeMemo(encodeMemo(id, keys), keys)).toBe(id)
  })

  test('memo is exactly 32 bytes', () => {
    expect(encodeMemo(crypto.randomUUID(), keys)).toMatch(/^0x[0-9a-f]{64}$/)
  })

  test('the same intent always produces the same memo', () => {
    // Idempotency depends on this. A memo is how we ask the chain whether an
    // intent already settled, so it must be derivable, not stored.
    const id = crypto.randomUUID()
    expect(encodeMemo(id, keys)).toBe(encodeMemo(id, keys))
  })

  test('rejects non-UUID input', () => {
    expect(() => encodeMemo('not-a-uuid', keys)).toThrow(/not a UUID/)
    expect(() => encodeMemo('', keys)).toThrow(/not a UUID/)
  })

  test('rejects a secret too short to key two derivations', () => {
    expect(() => memoKeys('short')).toThrow(/at least 32/)
  })
})

describe('what the memo hides', () => {
  test('the intent id does not appear in the memo', () => {
    const id = crypto.randomUUID()
    expect(encodeMemo(id, keys)).not.toContain(id.replace(/-/g, ''))
  })

  test('no fixed prefix brands the memo as ours', () => {
    // The old format led with 0x61636d65, ASCII "acme", so anyone could pick
    // our redemptions out of the chain by topic. Keyed output has no constant.
    const prefixes = new Set(
      Array.from({ length: 50 }, () => encodeMemo(crypto.randomUUID(), keys).slice(2, 10)),
    )
    expect(prefixes.size).toBe(50)
  })

  test('adjacent intent ids give unrelated memos', () => {
    const a = encodeMemo('00000000-0000-4000-8000-000000000001', keys)
    const b = encodeMemo('00000000-0000-4000-8000-000000000002', keys)
    expect(a.slice(0, 10)).not.toBe(b.slice(0, 10))
  })
})

describe('what the memo proves', () => {
  test('a memo written with another secret is not ours', () => {
    const id = crypto.randomUUID()
    expect(decodeMemo(encodeMemo(id, other), keys)).toBeNull()
  })

  test('random 32 bytes decode to nothing', () => {
    // Without the tag these would decrypt to some well-formed UUID, and the
    // indexer would have to ask the database about every passing transfer.
    for (let i = 0; i < 100; i++) {
      expect(
        decodeMemo(`0x${crypto.randomUUID().replace(/-/g, '')}${'00'.repeat(16)}`, keys),
      ).toBeNull()
    }
  })

  test('flipping one bit invalidates the memo', () => {
    const memo = encodeMemo(crypto.randomUUID(), keys)
    for (const index of [2, 20, 40, 65]) {
      const flipped = `${memo.slice(0, index)}${memo[index] === '0' ? '1' : '0'}${memo.slice(index + 1)}`
      expect(decodeMemo(flipped as `0x${string}`, keys)).toBeNull()
    }
  })

  test('the old plaintext format no longer decodes', () => {
    // 0x61636d65 + a UUID + padding, which anyone could once have written
    expect(decodeMemo(`0x61636d65${'11'.repeat(28)}`, keys)).toBeNull()
  })
})

describe('decoding foreign memos', () => {
  // The indexer sees every memo written to the token, most of them not ours.
  // Returning null rather than throwing keeps one bad log from stalling it.
  test('ignores the empty memo', () => {
    expect(decodeMemo(EMPTY_MEMO, keys)).toBeNull()
  })

  test('ignores absent, malformed and wrong-length memos', () => {
    expect(decodeMemo(null, keys)).toBeNull()
    expect(decodeMemo(undefined, keys)).toBeNull()
    expect(decodeMemo('0xzzzz' as `0x${string}`, keys)).toBeNull()
    expect(decodeMemo('0xdeadbeef', keys)).toBeNull()
    expect(decodeMemo(`0x${'ab'.repeat(40)}`, keys)).toBeNull()
  })
})
