import { describe, expect, test } from 'bun:test'
import { pathFor, routeFor } from '../src/lib/useScreen'

const ID = '9f1c2b7e-4a3d-4c1f-8e5a-0b6d7c8e9f01'

describe('screens as URLs', () => {
  test('a redemption keeps its id in the path', () => {
    expect(pathFor({ screen: 'cash-out', id: ID })).toBe(`/cash-out/${ID}`)
    expect(routeFor(`/cash-out/${ID}`)).toEqual({ screen: 'cash-out', id: ID })
  })

  test('a screen that has nothing to look up ignores an id', () => {
    expect(pathFor({ screen: 'send', id: ID })).toBe('/send')
    expect(routeFor(`/send/${ID}`)).toEqual({ screen: 'wallet' })
  })

  test('a malformed id lands on the screen rather than on a lookup that fails', () => {
    expect(routeFor('/cash-out/not-an-id')).toEqual({ screen: 'cash-out' })
  })

  test('every screen round trips through its own path', () => {
    for (const screen of ['wallet', 'add', 'send', 'cash-out', 'admin'] as const) {
      expect(routeFor(pathFor({ screen }))).toEqual({ screen })
    }
  })

  test('anything unrecognised is the wallet', () => {
    expect(routeFor('/nope')).toEqual({ screen: 'wallet' })
  })
})
