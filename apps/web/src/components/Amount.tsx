// Everything here is dollar-pegged, so cents are the unit. Below a cent the
// figure reads `< 0.01`, with the digits in the title and in `exact` mode,
// because a tooltip is not where a number lives on a phone.
const DECIMALS = 6
const UNIT = 10n ** BigInt(DECIMALS)
// Below this a value has no cents to show
const ONE_CENT = UNIT / 100n

export type Formatted = {
  whole: string
  // Sub-cent digits set back visually. Only ever populated in exact mode
  tail: string
  // Non-zero, but too small to show a cent
  belowACent: boolean
}

export function formatAmount(base: string | bigint, exact = false): Formatted {
  const value = typeof base === 'bigint' ? base : BigInt(base)
  const negative = value < 0n
  const abs = negative ? -value : value

  const grouped = (abs / UNIT).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',')
  const fraction = (abs % UNIT).toString().padStart(DECIMALS, '0')
  const sign = negative ? '−' : ''

  // Trailing zeros carry no information. What remains is exact.
  const digits = `${sign}0.${fraction.replace(/0+$/, '')}`

  if (abs > 0n && abs < ONE_CENT) {
    return exact
      ? { whole: digits, tail: '', belowACent: false }
      : { whole: '< 0.01', tail: '', belowACent: true }
  }

  return {
    whole: `${sign}${grouped}.${fraction.slice(0, 2)}`,
    tail: exact ? fraction.slice(2).replace(/0+$/, '') : '',
    belowACent: false,
  }
}

export function Amount({
  base,
  signed,
  exact,
  className,
}: {
  base: string | bigint
  // Prefix an explicit + so credits and debits are distinguishable at a glance
  signed?: 'credit' | 'debit'
  // Show every digit the token holds. For reconciliation, not for reading
  exact?: boolean
  className?: string
}) {
  const { whole, tail, belowACent } = formatAmount(base, exact)
  const prefix = signed === 'credit' ? '+' : signed === 'debit' ? '−' : ''
  const tone = signed === 'credit' ? 'credit' : signed === 'debit' ? 'debit' : ''

  // `−< 0.01` reads as two operators, and the row's colour and label already
  // say which way it went
  const sign = belowACent ? '' : prefix
  // The figure, for anything that is not a pair of eyes on a desktop
  const exactly = belowACent ? formatAmount(base, true).whole : undefined

  return (
    <span
      className={`amount ${tone} ${className ?? ''}`.trim()}
      {...(exactly ? { title: exactly, 'aria-label': exactly } : {})}
    >
      {sign}
      {whole}
      {tail && <span className="tail">{tail}</span>}
    </span>
  )
}

export function shortAddress(address: string): string {
  return `${address.slice(0, 6)}…${address.slice(-4)}`
}
