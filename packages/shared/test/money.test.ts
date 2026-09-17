import { describe, expect, test } from 'bun:test'
import {
  cents,
  centsToTokenAmount,
  deserializeAmount,
  formatCents,
  formatTokenAmount,
  parseTokenAmount,
  subCentDust,
  tokenAmount,
  tokenAmountToCents,
} from '../src/money.js'

describe('cents <-> token base units', () => {
  test('round-trips whole cents exactly', () => {
    for (const value of [0, 1, 99, 100, 10_025, 999_999_99]) {
      const units = centsToTokenAmount(cents(value))
      expect(tokenAmountToCents(units)).toBe(cents(value))
    }
  })

  test('one dollar is 1e6 base units', () => {
    expect(centsToTokenAmount(cents(100))).toBe(tokenAmount(1_000_000n))
  })

  test('refuses to silently drop sub-cent dust', () => {
    const dusty = tokenAmount(1_000_001n) // $1.000001
    expect(() => tokenAmountToCents(dusty)).toThrow(/whole number of cents/)
    expect(tokenAmountToCents(dusty, 'down')).toBe(cents(100))
    expect(subCentDust(dusty)).toBe(tokenAmount(1n))
  })

  test('rejects negative and fractional cents', () => {
    expect(() => cents(-1)).toThrow()
    expect(() => cents(1.5)).toThrow()
    expect(() => tokenAmount(-1n)).toThrow()
  })
})

describe('parsing and formatting', () => {
  test('parses decimal strings without floats', () => {
    expect(parseTokenAmount('100.25')).toBe(tokenAmount(100_250_000n))
    expect(parseTokenAmount('0.000001')).toBe(tokenAmount(1n))
    expect(parseTokenAmount('0')).toBe(tokenAmount(0n))
    expect(parseTokenAmount('1')).toBe(tokenAmount(1_000_000n))
  })

  test('parse survives values that break float math', () => {
    // 0.1 + 0.2 !== 0.3 in float; base units must be exact
    expect(parseTokenAmount('0.1') + parseTokenAmount('0.2')).toBe(
      parseTokenAmount('0.3') as bigint,
    )
  })

  test('rejects excess precision rather than truncating', () => {
    expect(() => parseTokenAmount('1.0000001')).toThrow(/decimal places/)
    expect(() => parseTokenAmount('abc')).toThrow(/invalid amount/)
    expect(() => parseTokenAmount('-1')).toThrow(/invalid amount/)
  })

  test('formats base units back to decimal strings', () => {
    expect(formatTokenAmount(100_250_000n)).toBe('100.250000')
    expect(formatTokenAmount(1n)).toBe('0.000001')
    expect(formatTokenAmount(0n)).toBe('0.000000')
  })

  test('parse/format round-trip', () => {
    for (const value of ['0.000001', '1.000000', '999999.999999']) {
      expect(formatTokenAmount(parseTokenAmount(value))).toBe(value)
    }
  })

  test('formats cents for display', () => {
    expect(formatCents(cents(10_025))).toBe('100.25')
    expect(formatCents(cents(5))).toBe('0.05')
    expect(formatCents(cents(0))).toBe('0.00')
  })
})

describe('wire serialization', () => {
  test('amounts cross the wire as strings', () => {
    const amount = parseTokenAmount('123.456789')
    expect(deserializeAmount(amount.toString())).toBe(amount)
    // JSON.stringify throws on bigint, which is why this is explicit
    expect(() => JSON.stringify({ amount })).toThrow()
  })

  test('rejects malformed base-unit strings', () => {
    expect(() => deserializeAmount('1.5')).toThrow()
    expect(() => deserializeAmount('-1')).toThrow()
    expect(() => deserializeAmount('')).toThrow()
  })
})
