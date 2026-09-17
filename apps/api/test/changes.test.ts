// The signal that tells a browser something of theirs moved.
//
// It carries what changed and whose it is, never the change. A NOTIFY payload
// caps at 8000 bytes, and pushing data would mean authorising every message;
// a signal only has to reach the right session, which then asks for the data
// through the routes it already could.
//
// Parsed from a channel any database user could write to, so it is untrusted
// input in the same way a request body is.
import { describe, expect, test } from 'bun:test'
import { parseChange } from '@acme/db'

const ADDRESS = `0x${'a1'.repeat(20)}`

describe('a change that should be delivered', () => {
  test('carries an address and what to refetch', () => {
    expect(parseChange(JSON.stringify({ address: ADDRESS, kinds: ['balance'] }))).toEqual({
      address: ADDRESS,
      kinds: ['balance'],
    })
  })

  test('several kinds travel together, so one settlement is one message', () => {
    const change = parseChange(
      JSON.stringify({ address: ADDRESS, kinds: ['balance', 'activity', 'offramps'] }),
    )
    expect(change?.kinds).toEqual(['balance', 'activity', 'offramps'])
  })
})

describe('anything else is dropped', () => {
  test.each([
    ['not json at all', '}{'],
    ['no address', JSON.stringify({ kinds: ['balance'] })],
    ['no kinds', JSON.stringify({ address: ADDRESS })],
    ['empty kinds', JSON.stringify({ address: ADDRESS, kinds: [] })],
    ['kinds is not a list', JSON.stringify({ address: ADDRESS, kinds: 'balance' })],
    ['an address that is not one', JSON.stringify({ address: 'me', kinds: ['balance'] })],
    [
      'a checksummed address, which would never match a lowercased session',
      JSON.stringify({ address: ADDRESS.toUpperCase(), kinds: ['balance'] }),
    ],
    ['a short address', JSON.stringify({ address: '0xabc', kinds: ['balance'] })],
  ])('%s', (_, payload) => {
    expect(parseChange(payload)).toBeNull()
  })

  // A kind nothing knows how to refetch would be a no-op at best, and the
  // client filters again anyway
  test('an unknown kind is stripped, and a message of only unknowns is dropped', () => {
    expect(
      parseChange(JSON.stringify({ address: ADDRESS, kinds: ['balance', 'secrets'] }))?.kinds,
    ).toEqual(['balance'])
    expect(parseChange(JSON.stringify({ address: ADDRESS, kinds: ['secrets'] }))).toBeNull()
  })

  // The payload names one address and the stream serves one session. A message
  // naming two could only be a mistake or an attempt.
  test('an address is a single string, never a list', () => {
    expect(parseChange(JSON.stringify({ address: [ADDRESS], kinds: ['balance'] }))).toBeNull()
  })
})
