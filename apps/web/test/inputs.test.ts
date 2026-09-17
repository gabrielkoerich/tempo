// What a money field accepts as it is typed.
//
// These stay text inputs because `type="number"` brings spinners, locale
// separators, and silently accepts "1e5" and "-1". Text inputs accept
// anything, though, and they did: an amount field took "aisjdiajsdi" happily
// and only complained at submit.
import { describe, expect, test } from 'bun:test'
import { acceptAmount, acceptDigits } from '../src/components/Form'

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
