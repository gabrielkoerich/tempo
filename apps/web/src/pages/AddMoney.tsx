import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type React from 'react'
import { useEffect, useState } from 'react'
import { AddMoneyPanel } from '../components/AddMoneyPanel'
import { Amount } from '../components/Amount'
import { Card, Field, TextInput } from '../components/Form'
import { copy } from '../copy'
import { api, type Onramp } from '../lib/api'
import { currentIssueFee } from '../lib/fees'
import { takeIntendedAmount } from '../lib/intent'

// Add money.
//
// The API returns once the payment is durable, not once the tokens exist, the
// mint happens in the worker, which holds the only issuer key. So the screen
// shows the real state as it progresses rather than claiming success early and
// hoping. Nothing here ever displays "done" before the chain says so.
export function AddMoney({ onClose }: { onClose: () => void }): React.ReactElement {
  const queryClient = useQueryClient()
  // Whatever they typed on the landing page, if they came from there. Read
  // once and cleared, so returning later starts fresh rather than resuming a
  // number from an earlier visit.
  const [amount, setAmount] = useState(() => takeIntendedAmount() ?? '25.00')
  const [card, setCard] = useState({ number: '', expiry: '12/30', cvc: '123' })
  const [intentId, setIntentId] = useState<string | null>(null)

  const methods = useQuery({ queryKey: ['payment-methods'], queryFn: api.paymentMethods })

  // The same figure the landing page struck through, so the two screens do not
  // disagree about who pays what
  const issueFee = useQuery({
    queryKey: ['issue-fee'],
    queryFn: currentIssueFee,
    staleTime: 60_000,
    retry: 1,
  })

  // The rail declares what it accepts, so the form offers those rather than
  // hard-coding numbers that would drift from the stub
  const testCards = (() => {
    const card = methods.data?.methods.find((method) => method.id === 'card')
    const values = card?.testValues.number
    return Array.isArray(values) ? values : []
  })()

  const start = useMutation({
    // On failure the intent id is dropped. It is the idempotency key, so
    // reusing it after a rejection would ask the api to replay a request it
    // never accepted, and the form would sit on a screen that never advances.
    onError: () => setIntentId(null),
    mutationFn: () => {
      // The id is generated here and reused on retry, so a dropped connection
      // or a double click cannot charge or mint twice.
      const id = intentId ?? crypto.randomUUID()
      setIntentId(id)
      return api.createOnramp({
        id,
        amountCents: Math.round(Number(amount) * 100),
        method: 'card',
        instrument: card,
      })
    },
  })

  const intent = useQuery({
    // Nested under the plural, so a push invalidating 'onramps' reaches it
    queryKey: ['onramps', intentId],
    queryFn: () => api.onramp(intentId as string),
    enabled: Boolean(intentId) && start.isSuccess,
    // The stream drives this. The timer covers a dropped stream, and stops
    // once nothing further is expected: `expired` and `payment_failed` are as
    // finished as `minted`, and were polled forever.
    refetchInterval: (query) => {
      const status = query.state.data?.onramp.status
      const settled = ['minted', 'mint_failed', 'payment_failed', 'expired']
      return status && settled.includes(status) ? false : 15_000
    },
  })

  const status = intent.data?.onramp.status ?? start.data?.onramp.status

  useEffect(() => {
    if (status === 'minted') {
      queryClient.invalidateQueries({ queryKey: ['balance'] })
      queryClient.invalidateQueries({ queryKey: ['activity'] })
    }
  }, [status, queryClient])

  const amountIsValid = Number(amount) >= 1 && Number.isFinite(Number(amount))
  const cardIsValid = card.number.replace(/\s/g, '').length >= 12

  if (status) {
    return <Progress onramp={(intent.data ?? start.data)?.onramp} onClose={onClose} />
  }

  return (
    <>
      <h1 className="title">Add money</h1>
      <p className="lede">Buy AcmeUSD with a card. It lands in your account in a second or two.</p>

      <Card
        as="form"
        onSubmit={(event: React.FormEvent) => {
          event.preventDefault()
          if (amountIsValid && cardIsValid) {
            start.mutate()
          }
        }}
      >
        <AddMoneyPanel amount={amount} onAmountChange={setAmount} issueFee={issueFee.data}>
          <Field
            id="card-number"
            label="Card number"
            hint={
              <>
                {testCards.map((number) => (
                  <button
                    key={number}
                    className="plain"
                    type="button"
                    style={{ marginRight: '1rem' }}
                    onClick={() => setCard({ ...card, number })}
                  >
                    {describeCard(number)}
                  </button>
                ))}
              </>
            }
          >
            <TextInput
              id="card-number"
              inputMode="numeric"
              digits={19}
              autoComplete="off"
              placeholder="4242 4242 4242 4242"
              value={card.number}
              onChange={(number) => setCard({ ...card, number })}
              required
            />
          </Field>

          <div className="actions">
            <button type="submit" disabled={!amountIsValid || !cardIsValid || start.isPending}>
              {start.isPending ? 'Taking payment…' : `Pay $${Number(amount || 0).toFixed(2)}`}
            </button>
            <button className="secondary" type="button" onClick={onClose}>
              Cancel
            </button>
          </div>
        </AddMoneyPanel>

        {start.error && (
          <p className="notice error" role="alert">
            {start.error.message}
          </p>
        )}

        {/* At the foot, small and set back. It is a caveat about the demo, not
            something anyone needs before typing a card number, and putting it
            above the field gave it the weight of an instruction. */}
        <p className="footnote">{copy.addMoney.simulated}</p>
      </Card>
    </>
  )
}

function describeCard(number: string): string {
  if (number.endsWith('0002')) {
    return 'Use a card that declines'
  }
  if (number.endsWith('9995')) {
    return 'Use a card with no funds'
  }
  return 'Use a card that works'
}

// Honest progress: each state says what has actually happened
function Progress({
  onramp,
  onClose,
}: {
  onramp: Onramp | undefined
  onClose: () => void
}): React.ReactElement {
  if (!onramp) {
    return <p className="empty">Starting…</p>
  }

  const failed = onramp.status === 'payment_failed' || onramp.status === 'mint_failed'
  const done = onramp.status === 'minted'

  return (
    <>
      <h1 className="title">
        {done ? 'Money added' : failed ? 'That did not go through' : 'Adding money…'}
      </h1>
      <p className="lede">
        <Amount base={onramp.amount} /> AcmeUSD for ${(onramp.usdCents / 100).toFixed(2)}
      </p>

      <ol className="ledger" style={{ marginTop: '2rem' }}>
        <Step
          label="Payment taken"
          state={
            onramp.status === 'payment_failed'
              ? 'failed'
              : onramp.status === 'created'
                ? 'doing'
                : 'done'
          }
        />
        <Step
          label="AcmeUSD issued to your account"
          state={
            done
              ? 'done'
              : onramp.status === 'mint_failed'
                ? 'failed'
                : failed
                  ? 'skipped'
                  : 'doing'
          }
        />
      </ol>

      {onramp.error && (
        <p className="notice error" role="alert">
          {onramp.error}
        </p>
      )}

      {onramp.status === 'mint_failed' && (
        <p className="hint">
          Your payment is safe and this will be retried automatically. Nothing was issued.
        </p>
      )}

      {/* Leaving is safe at any point, and saying so is the honest version of
          hiding the control. The payment is recorded and the worker mints
          whether or not anyone is watching this page. Close was the wrong word
          for something that is not a modal and not a dismissal. */}
      <div className="actions">
        <button type="button" onClick={onClose} className={done ? undefined : 'secondary'}>
          Back to my account
        </button>
      </div>
      {!done && !failed && (
        <p className="hint">This finishes on its own. You can leave this page.</p>
      )}
    </>
  )
}

function Step({
  label,
  state,
}: {
  label: string
  state: 'doing' | 'done' | 'failed' | 'skipped'
}): React.ReactElement {
  return (
    <li>
      <span className="entry-what">{label}</span>
      <span
        className="entry-amount"
        aria-label={state}
        style={{
          color:
            state === 'done'
              ? 'var(--credit)'
              : state === 'failed'
                ? 'var(--debit)'
                : 'var(--ink-faint)',
        }}
      >
        {state === 'doing' ? (
          // Moving, because this step is genuinely waiting on something. A dot
          // here read as a state the page had settled into.
          <span className="spinner" aria-hidden="true" />
        ) : state === 'done' ? (
          '✓'
        ) : state === 'failed' ? (
          '✕'
        ) : (
          '–'
        )}
      </span>
      <span className="entry-when">
        {state === 'doing' ? 'in progress' : state === 'skipped' ? 'not reached' : ''}
      </span>
    </li>
  )
}
