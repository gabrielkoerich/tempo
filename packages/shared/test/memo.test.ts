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

  // A fixed vector, not a round trip.
  //
  // Every other test here encodes and decodes with the same code, so a crypto
  // dependency that changed its output would still pass while every memo
  // already on chain stopped decoding. This pins the bytes.
  test('the format is stable across dependency upgrades', () => {
    const pinned = memoKeys('a-fixed-secret-for-the-test-vector')
    const vectors: Record<string, string> = {
      '3f2504e0-4f89-41d3-9a0c-0305e82c3301':
        '0x2dc23f00073e39707b9747e3cad71bf1cb4508abdd12cff63873a5dec8b1d2ef',
      '00000000-0000-4000-8000-000000000000':
        '0x23f23f60ea2b51b46d9a7753620755ba4ba464897823378de8c2aab055e7a365',
      'ffffffff-ffff-4fff-bfff-ffffffffffff':
        '0x46118c08517707f9b88507928c2b5bb2ed0ce8240677559154df6523b0068db9',
    }
    for (const [id, memo] of Object.entries(vectors)) {
      expect(encodeMemo(id, pinned)).toBe(memo)
      // These were written by @noble before the move to node:crypto. They still
      // decode, which is what says memos already on chain are safe.
      expect(decodeMemo(memo as `0x${string}`, pinned)).toBe(id)
    }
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
