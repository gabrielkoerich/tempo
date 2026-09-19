import { describe, expect, test } from 'bun:test'
import {
  ALLOWED_METHODS,
  BROADCAST_METHODS,
  disallowedMethod,
  foreignOrigin,
  needsSession,
} from '../src/relay.js'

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

// Who may call the relay at all.
//
// The endpoint proxies a node ACME pays for. Before this it answered anyone,
// which made it a free public gateway wearing our bill.
describe('the gate in front of the relay', () => {
  const APP = 'https://acme-usd.fly.dev'
  const ORIGINS = [APP, 'http://localhost:5173']

  test('a signed-out page may still quote the mint fee', () => {
    expect(needsSession({ method: 'eth_gasPrice' })).toBe(false)
    expect(needsSession({ method: 'eth_chainId' })).toBe(false)
  })

  test('everything worth stealing needs a session', () => {
    for (const method of ['eth_call', 'eth_getLogs', 'eth_sendRawTransaction', 'eth_estimateGas']) {
      expect(needsSession({ method })).toBe(true)
    }
  })

  // A batch is only as public as its least public entry
  test('one private call makes the whole batch private', () => {
    expect(needsSession([{ method: 'eth_gasPrice' }, { method: 'eth_getLogs' }])).toBe(true)
    expect(needsSession([{ method: 'eth_gasPrice' }, { method: 'eth_chainId' }])).toBe(false)
  })

  test('our own page is allowed', () => {
    expect(foreignOrigin({ origin: APP }, ORIGINS)).toBe(false)
    expect(foreignOrigin({ referer: `${APP}/send` }, ORIGINS)).toBe(false)
  })

  test('another site is not', () => {
    expect(foreignOrigin({ origin: 'https://evil.example' }, ORIGINS)).toBe(true)
    expect(foreignOrigin({ referer: 'https://evil.example/x' }, ORIGINS)).toBe(true)
  })

  // Browsers send Origin on every POST, so a request without one is a script
  test('a caller that sends neither header is not a browser', () => {
    expect(foreignOrigin({}, ORIGINS)).toBe(true)
  })

  // A prefix is not an origin. `acme-usd.fly.dev.evil.example` must not pass
  // Local dev answers on both plain http and TLS, so both must pass
  test('a second configured origin is also us', () => {
    expect(foreignOrigin({ origin: 'http://localhost:5173' }, ORIGINS)).toBe(false)
    expect(foreignOrigin({ origin: 'https://localhost:8443' }, ORIGINS)).toBe(true)
  })

  test('a lookalike domain is not us', () => {
    expect(foreignOrigin({ origin: `${APP}.evil.example` }, ORIGINS)).toBe(true)
    expect(foreignOrigin({ referer: 'https://acme-usd.fly.dev.evil.example/' }, ORIGINS)).toBe(true)
  })

  test('Origin wins over Referer, since it is the harder one to forge', () => {
    expect(foreignOrigin({ origin: 'https://evil.example', referer: `${APP}/` }, ORIGINS)).toBe(
      true,
    )
  })
})
