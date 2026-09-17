import { describe, expect, test } from 'bun:test'
import { ALLOWED_METHODS, BROADCAST_METHODS, disallowedMethod } from '../src/relay.js'

describe('relay method allowlist', () => {
  test('permits what wagmi needs to send a transaction', () => {
    for (const method of [
      'eth_fillTransaction',
      'eth_sendRawTransactionSync',
      'eth_getTransactionReceipt',
      'eth_chainId',
      'eth_call',
    ]) {
      expect(disallowedMethod({ method })).toBeNull()
    }
  })

  test('refuses methods that would make this an open gateway', () => {
    // The relay is public. Without a list it proxies anything to Tempo
    for (const method of [
      'eth_accounts',
      'personal_sign',
      'admin_peers',
      'debug_traceTransaction',
    ]) {
      expect(disallowedMethod({ method })).toBe(method)
    }
  })

  test('refuses a request with no method', () => {
    expect(disallowedMethod({})).toBe('<missing method>')
    expect(disallowedMethod({ method: 42 })).toBe('<missing method>')
  })

  test('checks every entry of a batch, not just the first', () => {
    // A blocked call hidden behind an allowed one must still be caught
    expect(disallowedMethod([{ method: 'eth_chainId' }, { method: 'personal_sign' }])).toBe(
      'personal_sign',
    )
    expect(disallowedMethod([{ method: 'eth_chainId' }, { method: 'eth_call' }])).toBeNull()
  })

  test('every broadcast method is itself allowed', () => {
    // Recording keys off BROADCAST_METHODS; if one were missing from the
    // allowlist it could never be recorded because it could never be called.
    for (const method of BROADCAST_METHODS) {
      expect(ALLOWED_METHODS.has(method)).toBe(true)
    }
  })
})
