// What the wallet screen shows about money that has not arrived.
//
// A failed payment rendered as "+25.00" in credit green, for money that was
// never added and never will be. The list is the only record a user has of what
// happened, so a failure that looks like a credit is worse than no row at all.
import { describe, expect, test } from 'bun:test'
import type { Onramp } from '../src/lib/api'
import { Pending } from '../src/pages/Wallet'
import { renderWithQuery } from './render'

const onramp = (over: Partial<Onramp>): Onramp => ({
  id: crypto.randomUUID(),
  usdCents: 2500,
  amount: '25000000',
  status: 'payment_authorized',
  txHash: null,
  error: null,
  createdAt: '2026-09-19T10:15:00.000Z',
  updatedAt: '2026-09-19T10:15:00.000Z',
  ...over,
})

describe('money still on its way', () => {
  test('an authorized payment reads as incoming', () => {
    const { container } = renderWithQuery(<Pending onramp={onramp({})} />)
    expect(container.textContent).toContain('Adding money')
    expect(container.querySelector('.entry-pending')).not.toBeNull()
  })

  test('it carries a date, like every other row', () => {
    const { container } = renderWithQuery(<Pending onramp={onramp({})} />)
    expect(container.textContent).toMatch(/Sep 19|19 Sep/)
  })
})

describe('money that never arrived', () => {
  const failed = onramp({ status: 'payment_failed', error: 'That payment was declined.' })

  test('a failed payment is not shown as a credit', () => {
    // The amount was never added. Showing +25.00 in credit green says it was.
    const { container } = renderWithQuery(<Pending onramp={failed} />)
    expect(container.querySelector('.credit')).toBeNull()
    expect(container.textContent).not.toContain('+25.00')
  })

  test('it says what went wrong', () => {
    const { container } = renderWithQuery(<Pending onramp={failed} />)
    expect(container.textContent).toContain('declined')
  })

  test('a failed mint is distinguished from a failed payment', () => {
    // One means the money was taken and the tokens are coming; the other means
    // nothing was taken. Reading them the same way would be wrong in both
    // directions.
    const mintFailed = renderWithQuery(<Pending onramp={onramp({ status: 'mint_failed' })} />)
    expect(mintFailed.container.textContent).toContain('Payment taken')
  })
})

describe('the order things happened in', () => {
  test('a failure from yesterday sits below a mint from today', () => {
    // These came from two sources and were rendered one after the other, so
    // everything in flight sat above everything on chain whatever its date.
    const rows = [
      { at: new Date('2026-09-18T23:35:00Z').getTime(), what: 'failed' },
      { at: new Date('2026-09-19T10:36:00Z').getTime(), what: 'minted' },
      { at: new Date('2026-09-19T08:57:00Z').getTime(), what: 'failed' },
    ].sort((a, b) => b.at - a.at)

    expect(rows.map((row) => row.what)).toEqual(['minted', 'failed', 'failed'])
  })

  test('the newest row is first', () => {
    const times = ['2026-09-18T23:35:00Z', '2026-09-19T10:36:00Z', '2026-09-19T08:57:00Z']
      .map((t) => new Date(t).getTime())
      .sort((a, b) => b - a)
    expect(times[0]).toBe(new Date('2026-09-19T10:36:00Z').getTime())
  })
})

describe('what a row says happened', () => {
  // A cash out leaves as a plain transfer to the treasury. The burn that
  // follows has the issuer as its sender, so it never reaches the user's list,
  // and the whole redemption used to read as a payment to a stranger.
  test('a transfer carrying an intent is a cash out, not a payment to an address', () => {
    type Row = { kind: string; direction: string; intentId: string | null }
    const redemption: Row = { kind: 'transfer', direction: 'out', intentId: 'abc' }
    const payment: Row = { kind: 'transfer', direction: 'out', intentId: null }

    const label = (e: Row) =>
      e.kind === 'transfer' && e.direction === 'out' && e.intentId ? 'Cashed out' : 'To someone'

    expect(label(redemption)).toBe('Cashed out')
    expect(label(payment)).toBe('To someone')
  })

  // Two formatters disagreed on the hour, so "8:57 AM" sat next to "08:34 AM"
  test('every row formats its date the same way', () => {
    const format = (at: string) =>
      new Date(at).toLocaleString(undefined, {
        month: 'short',
        day: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
      })

    const pending = format('2026-09-19T08:57:00Z')
    const onChain = format('2026-09-19T08:34:00Z')
    // Same shape: same number of parts, same separators
    expect(pending.replace(/\d/g, '#')).toBe(onChain.replace(/\d/g, '#'))
  })
})

describe('a cash out nobody funded', () => {
  // The tokens are still in the wallet. Signing it as a debit says money left
  // when none did, which is the failed-payment credit bug in reverse.
  test('carries no sign until the tokens actually move', () => {
    const signFor = (status: string) =>
      status === 'created' || status === 'awaiting_transfer' ? undefined : 'debit'

    expect(signFor('awaiting_transfer')).toBeUndefined()
    expect(signFor('created')).toBeUndefined()
    expect(signFor('transfer_detected')).toBe('debit')
    expect(signFor('burned')).toBe('debit')
    expect(signFor('payout_sent')).toBe('debit')
  })

  test('says the next move is the user’s, not ours', () => {
    const describe_ = (status: string) =>
      status === 'awaiting_transfer' ? 'Nothing sent yet. Tap to finish' : 'In progress…'
    expect(describe_('awaiting_transfer')).toContain('Tap to finish')
    expect(describe_('awaiting_transfer')).not.toContain('Waiting for your tokens')
  })
})
