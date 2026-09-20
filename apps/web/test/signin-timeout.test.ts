// A signature request that is never answered.
//
// Closing the wallet window can leave the request hanging rather than
// rejecting it. The mutation then stays pending, so the button reads
// "Signing in…" forever with no error and no way to retry.
import { describe, expect, test } from 'bun:test'
import { withTimeout } from '../src/lib/useSignIn'

describe('waiting on the wallet', () => {
  test('a signature that resolves is passed straight through', async () => {
    expect(await withTimeout(Promise.resolve('0xsigned'), 1_000)).toBe('0xsigned')
  })

  test('a rejection keeps its own message, so "cancelled" still reads as cancelled', async () => {
    await expect(withTimeout(Promise.reject(new Error('User rejected')), 1_000)).rejects.toThrow(
      'User rejected',
    )
  })

  test('a request that never answers fails instead of hanging', async () => {
    await expect(withTimeout(new Promise<string>(() => {}), 20)).rejects.toThrow(/did not answer/)
  })

  test('a slow but successful signature is not cut off early', async () => {
    const slow = new Promise<string>((resolve) => setTimeout(() => resolve('0xlate'), 30))
    expect(await withTimeout(slow, 300)).toBe('0xlate')
  })
})
