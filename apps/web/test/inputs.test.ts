// What a money field accepts as it is typed.
//
// These stay text inputs because `type="number"` brings spinners, locale
// separators, and silently accepts "1e5" and "-1". Text inputs accept
// anything, though, and they did: an amount field took "aisjdiajsdi" happily
// and only complained at submit.
import { describe, expect, test } from 'bun:test'
import { acceptAmount, acceptDigits, settleAmount } from '../src/components/Form'

describe('an amount field', () => {
  test('letters never land', () => {
    expect(acceptAmount('aisjdiajsdi')).toBe('')
    expect(acceptAmount('12abc34')).toBe('1234')
  })

  test('the states you pass through while typing survive', () => {
    expect(acceptAmount('')).toBe('')
    expect(acceptAmount('0')).toBe('0')
    expect(acceptAmount('0.')).toBe('0.')
    expect(acceptAmount('.5')).toBe('.5')
    expect(acceptAmount('0.50')).toBe('0.50')
  })

  test('a second decimal point is refused, not treated as a new number', () => {
    expect(acceptAmount('1.2.3')).toBe('1.23')
  })

  test('it stops at the precision the token actually has', () => {
    expect(acceptAmount('1.1234567890')).toBe('1.123456')
  })

  // Each of these parses as a number in JavaScript and none is a valid amount
  test.each(['-1', '1e5', '+5', 'Infinity', 'NaN', '0x10'])('%p cannot be typed', (raw) => {
    const typed = acceptAmount(raw)
    expect(typed).not.toContain('-')
    expect(typed).not.toContain('e')
    expect(typed).not.toContain('x')
    expect(typed).not.toContain('+')
  })
})

describe('a digits-only field', () => {
  test('a card number takes no spaces or letters', () => {
    expect(acceptDigits('4242 4242 4242 4242')).toBe('4242424242424242')
    expect(acceptDigits('42a42')).toBe('4242')
  })

  test('it stops at its length rather than growing forever', () => {
    expect(acceptDigits('1'.repeat(40), 19)).toHaveLength(19)
  })
})

// Typing stays untouched, the finished number settles.
//
// Formatting while typing makes "10.5" unreachable: the cursor jumps as soon as
// the dot lands. On blur the number is done, and "100" reading as "100.00" next
// to a quote that says "100.00" is the whole point.
describe('an amount settling on blur', () => {
  test('a whole number gains its cents', () => {
    expect(settleAmount('100')).toBe('100.00')
  })

  test('a short decimal is padded', () => {
    expect(settleAmount('10.5')).toBe('10.50')
  })

  test('more precision than cents is rounded, not truncated', () => {
    expect(settleAmount('0.015722')).toBe('0.02')
  })

  test('an empty field stays empty, so it does not read as zero', () => {
    expect(settleAmount('')).toBe('')
  })

  test('a lone dot is left alone rather than becoming NaN', () => {
    expect(settleAmount('.')).toBe('.')
  })
})
