import { useQuery } from '@tanstack/react-query'
import type React from 'react'
import { useState } from 'react'
import { parseUnits } from 'viem'
import { Amount } from '../components/Amount'
import { AmountInput, Card, Field, Readout, TextInput } from '../components/Form'
import { RedemptionProgress } from '../components/RedemptionProgress'
import { copy } from '../copy'
import { api } from '../lib/api'
import { friendlyChainError } from '../lib/errors'
import { estimateTransferFee, redeemable } from '../lib/fees'
import { useRedemption } from '../lib/useRedemption'

// Cash out.
//
// ACME cannot move first: the tokens are the user's and only their wallet can
// authorize the transfer. So we quote, the user sends to the issuer with a
// memo, and dollars are released only once those tokens are burned.

// The rail takes three test accounts and refuses everything else, so an empty
// field would be a quiz with its answer printed underneath
const TEST_ACCOUNTS = [
  ['000123456789', 'pays out'],
  ['000111111116', 'declines'],
  ['000222222227', 'insufficient funds'],
] as const

export function CashOut({
  token,
  address,
  explorer,
  intentId: watching,
  onWatch,
  onClose,
}: {
  token: `0x${string}`
  // The session's wallet, not whichever account the wallet has selected
  address: string
  explorer: string
  // A redemption already under way, from `/cash-out/:id`
  intentId?: string
  onWatch: (id: string) => void
  onClose: () => void
}): React.ReactElement {
  const [amount, setAmount] = useState('')
  const [routingNumber, setRoutingNumber] = useState('110000000')
  const [accountNumber, setAccountNumber] = useState('000123456789')

  const config = useQuery({ queryKey: ['config'], queryFn: api.config })
  const issuerAddress = config.data?.issuerAddress ?? undefined
  const balance = useQuery({ queryKey: ['balance'], queryFn: () => api.balance() })
  const held = BigInt(balance.data?.amount ?? '0')

  const redemption = useRedemption({
    token,
    address,
    ...(watching ? { watching } : {}),
    onWatch,
  })

  const parsed = parseAmount(amount)

  // A gas estimate is a simulation: the node reverts if the call would revert,
  // so this is the rehearsal that costs nothing
  const feeQuote = useQuery({
    queryKey: ['cash-out-fee', issuerAddress, parsed?.toString(), address],
    // Guarded here rather than asserted. `enabled` keeps the query from running
    // but does not narrow the types it closes over, so asserting is the compiler
    // being told something it cannot check
    queryFn: () => {
      if (!issuerAddress || parsed === null) {
        throw new Error('no quote to estimate')
      }
      return estimateTransferFee({
        token,
        from: address as `0x${string}`,
        to: issuerAddress,
        amount: parsed,
      })
    },
    enabled: Boolean(issuerAddress) && parsed !== null && parsed > 0n,
    retry: false,
  })
  const fee = feeQuote.data?.fee

  if (redemption.offramp) {
    // `error` comes along with `fundError`. Closing the wallet rejects the
    // transfer after the quote is durable, and this view replaced the form that
    // would have shown it, so it was rendered by nothing.
    return (
      <RedemptionProgress
        offramp={redemption.offramp}
        explorer={explorer}
        onClose={onClose}
        onFund={redemption.fund}
        funded={redemption.funded}
        funding={redemption.funding}
        fundError={redemption.fundError ?? redemption.error}
      />
    )
  }

  // Someone who followed a link came to look at a redemption, not to start one
  if (watching) {
    return (
      <>
        <h1 className="title">Cashing out</h1>
        <p className="lede">
          {redemption.missing ? 'We could not find this cash out.' : 'Loading…'}
        </p>
        <div className="actions">
          <button type="button" onClick={onClose}>
            Back to account
          </button>
        </div>
      </>
    )
  }

  // The entered amount is what leaves the account. The fee comes out of it, so
  // the balance is the largest thing anyone can type
  const payout = parsed !== null && fee !== undefined ? redeemable(parsed, fee) : null
  const withinBalance = parsed !== null && parsed <= held
  // The rail pays dollars, and it will not pay less than one
  const MINIMUM = 1_000_000n
  const ready =
    payout !== null &&
    payout >= MINIMUM &&
    withinBalance &&
    Boolean(accountNumber) &&
    !feeQuote.isError

  return (
    <>
      <h1 className="title">Cash out</h1>
      <p className="lede">
        Turn AcmeUSD back into dollars. You have <Amount base={held} />.
      </p>

      <Card
        as="form"
        onSubmit={(event: React.FormEvent) => {
          event.preventDefault()
          if (ready && payout !== null) {
            redemption.start({ amount: payout, routingNumber, accountNumber })
          }
        }}
      >
        <Field
          id="cash-amount"
          label="You cash out"
          action={
            held > 0n ? (
              <button
                className="plain max"
                type="button"
                onClick={() => setAmount(formatAll(held))}
              >
                MAX
              </button>
            ) : null
          }
        >
          <AmountInput
            id="cash-amount"
            value={amount}
            onChange={setAmount}
            unit="AcmeUSD"
            required
          />
        </Field>

        <Readout label="You receive" unit="USD">
          {payout !== null ? <Amount base={payout} /> : <span>0.00</span>}
        </Readout>

        <dl className="meta meta-inline">
          <div>
            {/* Named for who receives it. "Fee" alone reads as ours, and this
                one is gas: it goes to the network, and ACME takes nothing */}
            <dt>Network fee, paid to Tempo</dt>
            <dd>{fee !== undefined ? <Amount base={fee} exact /> : '—'}</dd>
          </div>
        </dl>

        <Field
          id="cash-account"
          label="Bank account"
          hint={
            <>
              {copy.cashOut.destination}
              <span className="test-values">
                {TEST_ACCOUNTS.map(([number, what]) => (
                  <button
                    key={number}
                    className="plain"
                    type="button"
                    onClick={() => setAccountNumber(number)}
                  >
                    {number} {what}
                  </button>
                ))}
              </span>
            </>
          }
        >
          <TextInput
            id="cash-account"
            inputMode="numeric"
            digits={17}
            value={accountNumber}
            onChange={setAccountNumber}
            placeholder="000123456789"
            required
          />
        </Field>

        <Field id="cash-routing" label="Routing number">
          <TextInput
            id="cash-routing"
            inputMode="numeric"
            digits={17}
            value={routingNumber}
            onChange={setRoutingNumber}
            required
          />
        </Field>

        {feeQuote.isError && withinBalance && (
          <p className="notice error" role="alert">
            {friendlyChainError(feeQuote.error)} Nothing has been sent.
          </p>
        )}

        {parsed !== null && !withinBalance && (
          <p className="notice error" role="alert">
            That is more than you have. You hold <Amount base={held} />.{' '}
            <button className="plain" type="button" onClick={() => setAmount(formatAll(held))}>
              Use all of it
            </button>
          </p>
        )}

        {payout !== null && payout < MINIMUM && withinBalance && (
          <p className="notice error" role="alert">
            {payout === 0n
              ? 'Too small to cash out. The network fee would take all of it.'
              : 'The smallest payout is $1.00, after the network fee.'}
          </p>
        )}

        <div className="actions">
          <button type="submit" disabled={!ready || redemption.starting}>
            {redemption.starting ? 'Confirming…' : 'Cash out'}
          </button>
          <button className="secondary" type="button" onClick={onClose}>
            Cancel
          </button>
        </div>

        {redemption.error && (
          <p className="notice error" role="alert">
            {friendlyChainError(redemption.error)}
          </p>
        )}
      </Card>
    </>
  )
}

// Six decimals, so the field holds the balance exactly rather than a rounding
// of it that could sit above what is actually held
function formatAll(base: bigint): string {
  const whole = base / 1_000_000n
  const fraction = (base % 1_000_000n).toString().padStart(6, '0')
  return `${whole}.${fraction}`.replace(/\.?0+$/, '')
}

function parseAmount(input: string): bigint | null {
  const trimmed = input.trim()
  if (!/^\d+(\.\d{1,6})?$/.test(trimmed)) {
    return null
  }
  try {
    const value = parseUnits(trimmed, 6)
    return value > 0n ? value : null
  } catch {
    return null
  }
}
