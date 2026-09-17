import { describe, expect, test } from 'bun:test'
import { formatAmount } from '../src/components/Amount'
import { canAfford, maxSendable } from '../src/lib/fees'

const render = (base: string, exact = false) => {
  const { whole, tail } = formatAmount(base, exact)
  return whole + tail
}

// Everything here is dollar-pegged, so cents are the unit. Six decimals is what
// the token stores, not what anyone reads.
describe('how much precision to show', () => {
  test('a round amount stops at cents', () => {
    expect(render('100000000')).toBe('100.00')
  })

  test('cents always show, even when zero', () => {
    // Money is written with cents. 100.0 and 100 both read as unfinished
    expect(formatAmount('100000000').whole).toBe('100.00')
    expect(render('1500000')).toBe('1.50')
  })

  test('sub-cent digits are dropped, not shown in a lighter colour', () => {
    // "−0.000547", with a bright 0.00 and a faded 0547, read as a broken
    // number rather than as a small one
    expect(render('25005062')).toBe('25.00')
    expect(render('15584')).toBe('0.01')
  })

  test('thousands are grouped', () => {
    expect(render('1234567000000')).toBe('1,234,567.00')
  })

  test('negatives keep their sign', () => {
    expect(render('-25000000')).toBe('−25.00')
  })
})

// Rounding a real amount to 0.00 would say nothing happened when something did
describe('an amount too small to reach a cent', () => {
  test('says so rather than reading as zero', () => {
    expect(render('547')).toBe('< 0.01')
    expect(render('9999')).toBe('< 0.01')
  })

  // A tooltip is not where a number lives, so the exact figure is always one
  // `exact` away for the screens that quote a fee before it is charged
  test('the figure is still reachable', () => {
    expect(render('547', true)).toBe('0.000547')
    expect(render('9999', true)).toBe('0.009999')
  })

  test('exactly one cent is a cent, not less than one', () => {
    expect(render('10000')).toBe('0.01')
  })

  test('actual zero is zero, not "less than a cent"', () => {
    expect(render('0')).toBe('0.00')
    expect(formatAmount('0').belowACent).toBe(false)
  })

  // `−< 0.01` reads as two operators. The row's colour and label carry the
  // direction instead, and the figure carries its own sign in the title.
  test('it drops the sign, which would read as a second operator', () => {
    expect(render('-547')).toBe('< 0.01')
    expect(formatAmount('-547', true).whole).toBe('−0.000547')
  })

  test('it is flagged, so the markup can drop a duplicate sign', () => {
    expect(formatAmount('547').belowACent).toBe(true)
    expect(formatAmount('25000000').belowACent).toBe(false)
  })
})

// The balance sheet exists to prove assets equal liabilities. A rounded sheet
// cannot, so it asks for every digit.
describe('exact mode, for reconciliation', () => {
  test('nothing is rounded away', () => {
    for (const base of ['1', '999999', '100000001', '25000000', '123456789']) {
      const shown = render(base, true).replace(/,/g, '')
      expect(BigInt(Math.round(Number(shown) * 1e6))).toBe(BigInt(base))
    }
  })

  test('the tail stays separate, so it can be set back visually', () => {
    const { whole, tail } = formatAmount('15584', true)
    expect(whole).toBe('0.01')
    expect(tail).toBe('5584')
  })

  test('a round amount still has no tail', () => {
    expect(formatAmount('100000000', true).tail).toBe('')
    expect(render('100000000', true)).toBe('100.00')
  })

  test('it never says "less than a cent", because that is not a figure', () => {
    expect(render('547', true)).toBe('0.000547')
    expect(formatAmount('547', true).belowACent).toBe(false)
  })
})

describe('the most that can actually be moved', () => {
  test('the full balance is never sendable, because the fee sits on top', () => {
    // Cashing out 25.00 with a balance of 25.00 reverts for insufficient funds,
    // after the fee has been paid to find out. The form must not offer it.
    const balance = 25_000_000n
    const fee = 6_453n
    expect(canAfford(balance, balance, fee)).toBe(false)
    expect(maxSendable(balance, fee)).toBe(balance - fee)
  })

  test('the max leaves exactly the fee behind', () => {
    const balance = 25_000_000n
    const fee = 6_453n
    expect(canAfford(balance, maxSendable(balance, fee), fee)).toBe(true)
  })

  test('a balance smaller than the fee can move nothing', () => {
    expect(maxSendable(1_000n, 6_453n)).toBe(0n)
    expect(canAfford(1_000n, 1n, 6_453n)).toBe(false)
  })

  test('sending nothing is not affordable, whatever the balance', () => {
    expect(canAfford(25_000_000n, 0n, 6_453n)).toBe(false)
  })
})
