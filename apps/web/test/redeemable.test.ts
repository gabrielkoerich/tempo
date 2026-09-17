// What a redemption pays out when the fee comes out of the amount.
//
// "Cash out 25" used to mean 25 plus a fee, so typing your whole balance always
// built a transaction the network rejected. It now means 25 leaves the account.
import { describe, expect, test } from 'bun:test'
import { maxSendable, redeemable } from '../src/lib/fees'

const dollars = (n: string) => BigInt(Math.round(Number(n) * 1e6))

describe('what reaches the bank', () => {
  test('the fee comes out of the amount, not on top of it', () => {
    // 25 leaves, a fee of 0.000548 is paid from it, the rest floors to a cent
    expect(redeemable(dollars('25'), 548n)).toBe(dollars('24.99'))
  })

  test('what leaves never exceeds what was asked for', () => {
    const fee = 548n
    for (const asked of ['1', '25', '100.5', '9999.999999']) {
      const total = dollars(asked)
      expect(redeemable(total, fee) + fee).toBeLessThanOrEqual(total)
    }
  })

  // The payout is dollars, and dollars do not go to six places
  test('the result is always a whole number of cents', () => {
    for (const fee of [1n, 548n, 9_999n, 123_456n]) {
      expect(redeemable(dollars('25'), fee) % 10_000n).toBe(0n)
    }
  })

  test('a fee larger than the amount pays out nothing', () => {
    expect(redeemable(dollars('0.5'), dollars('1'))).toBe(0n)
    expect(redeemable(100n, 100n)).toBe(0n)
  })

  // The point of the change: your whole balance is a valid thing to type
  test('the entire balance can be cashed out', () => {
    const balance = dollars('25')
    const fee = 548n
    const payout = redeemable(balance, fee)
    expect(payout).toBeGreaterThan(0n)
    expect(payout + fee).toBeLessThanOrEqual(balance)
  })

  // Flooring absorbs up to a cent, which is far more than a fee estimate ever
  // moves, so a fee that comes in higher than quoted still clears
  test('it survives the fee landing higher than quoted', () => {
    const balance = dollars('25')
    const quoted = 548n
    const payout = redeemable(balance, quoted)
    const actual = quoted * 3n
    expect(payout + actual).toBeLessThanOrEqual(balance)
  })

  test('sending, which is not a redemption, still takes the fee on top', () => {
    expect(maxSendable(dollars('25'), 548n)).toBe(dollars('25') - 548n)
  })
})
