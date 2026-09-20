// A signature that never arrives.
//
// Connecting spends the click, so the signature needs a second popup that is
// no longer inside a user gesture. A blocker refuses it and the SDK throws
// `Failed to open popup` from its own polling loop, not from the promise we
// await. Unhandled, that leaves the button reading "Signing in…" forever.
import { describe, expect, test } from 'bun:test'
import { awaitSignature, POPUP_BLOCKED } from '../src/lib/useSignIn'

describe('waiting on the wallet', () => {
  test('a signature that resolves is passed straight through', async () => {
    expect(await awaitSignature(Promise.resolve('0xsigned'), { ms: 1_000 })).toBe('0xsigned')
  })

  test('a rejection keeps its own message, so "cancelled" still reads as cancelled', async () => {
    await expect(
      awaitSignature(Promise.reject(new Error('User rejected')), { ms: 1_000 }),
    ).rejects.toThrow('User rejected')
  })

  test('a blocked popup fails at once, with something the user can act on', async () => {
    const target = new EventTarget()
    const never = new Promise<string>(() => {})
    const waiting = awaitSignature(never, { ms: 30_000, target })

    const event = new Event('unhandledrejection') as Event & { reason?: unknown }
    event.reason = new Error('Failed to open popup')
    target.dispatchEvent(event)

    await expect(waiting).rejects.toThrow(POPUP_BLOCKED)
  })

  test('an unrelated rejection elsewhere on the page is ignored', async () => {
    const target = new EventTarget()
    const waiting = awaitSignature(Promise.resolve('0xsigned'), { ms: 1_000, target })

    const event = new Event('unhandledrejection') as Event & { reason?: unknown }
    event.reason = new Error('some other failure')
    target.dispatchEvent(event)

    expect(await waiting).toBe('0xsigned')
  })

  test('a request that never answers fails instead of hanging', async () => {
    await expect(awaitSignature(new Promise<string>(() => {}), { ms: 20 })).rejects.toThrow(
      /did not answer/,
    )
  })

  test('a slow but successful signature is not cut off early', async () => {
    const slow = new Promise<string>((resolve) => setTimeout(() => resolve('0xlate'), 30))
    expect(await awaitSignature(slow, { ms: 300 })).toBe('0xlate')
  })
})
