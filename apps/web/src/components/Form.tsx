import type React from 'react'

// The shared pieces every screen's form is built from.
//
// Each screen used to write its own label, input and hint, so they drifted: the
// landing page grew a rounded card with panelled fields while add money, send
// and cash out kept plain ones, and moving between them changed the furniture
// for no reason a user could see. These are the furniture.

// The container. One radius, one background, one width, wherever it is used.
export function Card({
  children,
  as: Element = 'div',
  ...rest
}: {
  children: React.ReactNode
  as?: 'div' | 'form' | 'section'
} & React.HTMLAttributes<HTMLElement>): React.ReactElement {
  return (
    <Element className="card" {...rest}>
      {children}
    </Element>
  )
}

// A labelled field: the label, then the well the value sits in, then the hint.
//
// The label used to sit inside the well, above the input. That put two things
// of different kinds in one box, and left the well's height depending on how
// long the label was. Outside, every well on a screen is the same height and
// holds one thing: the value.
export function Field({
  id,
  label,
  hint,
  action,
  children,
}: {
  id: string
  label: string
  hint?: React.ReactNode
  // Something that acts on this field, like MAX. It belongs beside
  // the label rather than buried in the hint, which is where it was.
  action?: React.ReactNode
  children: React.ReactNode
}): React.ReactElement {
  return (
    <div className="field">
      <div className="field-head">
        <label className="field-label" htmlFor={id}>
          {label}
        </label>
        {action}
      </div>
      <div className="panel">{children}</div>
      {hint && <p className="panel-hint">{hint}</p>}
    </div>
  )
}

// A field the user does not fill in: a quote, a total, a converted amount.
//
// It is built from the same parts as `Field` so the pair reads as one exchange.
// "You pay" and "You receive" differ in whether you can type in them, and in
// nothing else.
export function Readout({
  label,
  unit,
  hint,
  children,
}: {
  label: string
  unit?: string
  hint?: React.ReactNode
  children: React.ReactNode
}): React.ReactElement {
  return (
    <div className="field">
      <div className="field-head">
        <span className="field-label">{label}</span>
      </div>
      <div className="panel">
        <p className="panel-value">
          {children}
          {unit && <span className="panel-unit">{unit}</span>}
        </p>
      </div>
      {hint && <p className="panel-hint">{hint}</p>}
    </div>
  )
}

// What a money field will accept as it is typed.
//
// `type="number"` brings spinners, locale-dependent separators, and silently
// accepts "1e5" and "-1", so these stay text inputs. Text inputs accept
// anything, though, and they did: an amount field took "aisjdiajsdi" happily
// and only complained once the form was submitted. Rejecting the keystroke is
// the earlier and quieter answer.
//
// A lone "." and a trailing "." are kept, because both are states you pass
// through while typing "0.5".
export function acceptAmount(raw: string, decimals = 6): string {
  const cleaned = raw.replace(/[^\d.]/g, '')
  const [whole = '', ...rest] = cleaned.split('.')
  if (rest.length === 0) {
    return whole
  }
  return `${whole}.${rest.join('').slice(0, decimals)}`
}

// Settle a typed amount to whole cents when the field loses focus.
//
// Not while typing: reformatting under the cursor makes "10.5" impossible to
// reach. On blur the number is finished, and "100" reading as "100.00" beside a
// quote that already says "100.00" is the point.
export function settleAmount(raw: string): string {
  if (raw === '' || !/\d/.test(raw)) {
    return raw
  }
  const value = Number(raw)
  return Number.isFinite(value) ? value.toFixed(2) : raw
}

export function acceptDigits(raw: string, max?: number): string {
  const digits = raw.replace(/\D/g, '')
  return max ? digits.slice(0, max) : digits
}

// The one number a screen is about.
//
// The unit follows the number, where the quote it is compared against already
// put it: "25 USD" against "25 AcmeUSD". It used to lead with a `$` glyph, so
// the two halves of the same exchange were written in two different notations
// and could not be read as a pair.
export function AmountInput({
  id,
  value,
  onChange,
  unit,
  ...rest
}: {
  id: string
  value: string
  onChange: (value: string) => void
  unit: string
} & Omit<
  React.InputHTMLAttributes<HTMLInputElement>,
  'onChange' | 'value' | 'id'
>): React.ReactElement {
  return (
    <div className="panel-value">
      <input
        id={id}
        type="text"
        inputMode="decimal"
        className="amount-input"
        value={value}
        onChange={(event) => onChange(acceptAmount(event.target.value))}
        {...rest}
        onBlur={(event) => {
          onChange(settleAmount(event.target.value))
          rest.onBlur?.(event)
        }}
      />
      <span className="panel-unit">{unit}</span>
    </div>
  )
}

// Everything that is not an amount: a card number, an account number, an
// address. Plain, full width, and the same on every screen.
export function TextInput({
  id,
  value,
  onChange,
  digits,
  ...rest
}: {
  id: string
  value: string
  onChange: (value: string) => void
  // A field that can only be digits: a card number, an account number, a
  // routing number. Letters are refused as they are typed rather than at
  // submit, where the field had already accepted them.
  digits?: number | true
} & Omit<
  React.InputHTMLAttributes<HTMLInputElement>,
  'onChange' | 'value' | 'id'
>): React.ReactElement {
  return (
    <input
      id={id}
      type="text"
      className="panel-input"
      value={value}
      onChange={(event) =>
        onChange(
          digits
            ? acceptDigits(event.target.value, digits === true ? undefined : digits)
            : event.target.value,
        )
      }
      {...rest}
    />
  )
}
