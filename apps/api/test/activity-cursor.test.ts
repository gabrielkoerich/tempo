// Where a page of activity stopped.
//
// The cursor is the sort key rather than a count, because the list grows at the
// head: with an offset, one mint landing between two requests shifts everything
// down, so page two repeats a row and the row it displaced is never shown.
import { describe, expect, test } from 'bun:test'
import { formatActivityCursor, parseActivityCursor } from '../src/queries.js'

const row = {
  txHash: '0xabc',
  logIndex: 3,
  blockNumber: '918273',
  blockTime: new Date(),
  kind: 'transfer' as const,
  direction: 'in' as const,
  counterparty: '0x00',
  amount: '1000000',
  intentId: null,
}

describe('the activity cursor', () => {
  test('a row round trips through its cursor', () => {
    expect(parseActivityCursor(formatActivityCursor(row))).toEqual({
      blockNumber: 918273n,
      logIndex: 3,
    })
  })

  test('no cursor means the first page', () => {
    expect(parseActivityCursor(undefined)).toBeUndefined()
    expect(parseActivityCursor('')).toBeUndefined()
  })

  // It reaches a SQL comparison, so anything not two plain integers is refused
  // here rather than coerced into something that reads as one
  test.each([
    ['1', 'no log index'],
    ['a:1', 'a word where a block number goes'],
    ['1:-1', 'a negative index'],
    ['1:1:1', 'a third field'],
    ['1:1 OR 1=1', 'an injection attempt'],
    ['1.5:0', 'a fraction'],
  ])('%p is refused (%s)', (raw) => {
    expect(parseActivityCursor(raw)).toBeUndefined()
  })

  // A block number past 2^53. Postgres bigints outlive JavaScript numbers, and
  // the cursor is the one place a block number is parsed from text.
  test('a block number too large for a number survives', () => {
    expect(parseActivityCursor('9007199254740993:0')?.blockNumber).toBe(9007199254740993n)
  })
})
