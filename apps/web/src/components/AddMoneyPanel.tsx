import type React from 'react'
import { Amount } from './Amount'
import { AmountInput, Field, Readout } from './Form'

// The add-money quote, shared by the landing page and the add-money screen.
//
// These were two forms asking the same question. The landing page showed what
// you pay, what you receive and who covers the fee; the add-money screen asked
// for the amount again in a different shape and showed none of it. Signing in
// between them discarded what had been typed, so the app made an offer and then
// forgot it.
//
// One panel, two actions. Signed out it ends in sign-in; signed in it ends in a
// card and a payment. The numbers above that are identical, because they are
// the same numbers.
export function AddMoneyPanel({
  amount,
  onAmountChange,
  issueFee,
  children,
}: {
  amount: string
  onAmountChange: (value: string) => void
  // What ACME absorbs to put this on chain. Undefined while it is being read.
  issueFee?: bigint | undefined
  children: React.ReactNode
}): React.ReactElement {
  const dollars = Number.parseFloat(amount)
  const valid = Number.isFinite(dollars) && dollars >= 1
  // One dollar, one AcmeUSD. Six decimals, so cents scale exactly.
  const receives = valid ? BigInt(Math.round(dollars * 1e6)) : 0n

  return (
    <>
      <Field id="amount" label="You pay">
        <AmountInput id="amount" value={amount} onChange={onAmountChange} unit="USD" required />
      </Field>

      <Readout label="You receive" unit="AcmeUSD">
        <Amount base={receives} />
      </Readout>

      <dl className="meta">
        <div>
          <dt>ACME fee</dt>
          <dd>Free</dd>
        </div>
        <div>
          {/* Struck through, not hidden. A cost someone else absorbs is more
              convincing when its size is visible. */}
          <dt>Network fee, paid to Tempo</dt>
          <dd>
            {issueFee !== undefined && (
              <s className="struck">
                <Amount base={issueFee} exact />
              </s>
            )}
            <span className="covered">Paid by ACME</span>
          </dd>
        </div>
      </dl>

      {children}
    </>
  )
}
