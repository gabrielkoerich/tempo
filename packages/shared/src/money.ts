// Two units exist and must never be confused: token base units (bigint, 6dp)
// and USD cents (integer). Floats are never used for either.

// USD-denominated TIP-20 tokens on Tempo use 6 decimals
export const TOKEN_DECIMALS = 6

const ONE_TOKEN = 10n ** BigInt(TOKEN_DECIMALS)

// Base units in one USD cent, given 6dp tokens pegged 1:1 to USD
const UNITS_PER_CENT = ONE_TOKEN / 100n

// Branded so base units cannot be mixed up with cents
export type TokenAmount = bigint & { readonly __brand: 'TokenAmount' }

export type Cents = number & { readonly __brand: 'Cents' }

export function tokenAmount(value: bigint): TokenAmount {
  if (value < 0n) {
    throw new RangeError('token amount cannot be negative')
  }
  return value as TokenAmount
}

export function cents(value: number): Cents {
  if (!Number.isInteger(value)) {
    throw new RangeError('cents must be an integer')
  }
  if (value < 0) {
    throw new RangeError('cents cannot be negative')
  }
  return value as Cents
}

// Exact, because UNITS_PER_CENT divides evenly at 6dp
export function centsToTokenAmount(value: Cents): TokenAmount {
  return tokenAmount(BigInt(value) * UNITS_PER_CENT)
}

// Sub-cent dust cannot be paid out over USD rails, so callers must say which
// way it rounds rather than silently losing it.
export function tokenAmountToCents(
  value: TokenAmount,
  rounding: 'exact' | 'down' = 'exact',
): Cents {
  const remainder = value % UNITS_PER_CENT
  if (remainder !== 0n && rounding === 'exact') {
    throw new RangeError(`amount ${value} is not a whole number of cents`)
  }
  return cents(Number((value - remainder) / UNITS_PER_CENT))
}

// Sub-cent remainder that cannot be settled over USD rails
export function subCentDust(value: TokenAmount): TokenAmount {
  return tokenAmount(value % UNITS_PER_CENT)
}

// Parse a decimal string into base units, without floats
export function parseTokenAmount(input: string): TokenAmount {
  const trimmed = input.trim()
  if (!/^\d+(\.\d+)?$/.test(trimmed)) {
    throw new RangeError(`invalid amount: ${input}`)
  }
  const [whole = '0', fraction = ''] = trimmed.split('.')
  if (fraction.length > TOKEN_DECIMALS) {
    throw new RangeError(`more than ${TOKEN_DECIMALS} decimal places: ${input}`)
  }
  const padded = fraction.padEnd(TOKEN_DECIMALS, '0')
  return tokenAmount(BigInt(whole) * ONE_TOKEN + BigInt(padded || '0'))
}

// Format base units for display, never for arithmetic
export function formatTokenAmount(value: TokenAmount | bigint): string {
  const negative = value < 0n
  const abs = negative ? -value : value
  const whole = abs / ONE_TOKEN
  const fraction = (abs % ONE_TOKEN).toString().padStart(TOKEN_DECIMALS, '0')
  return `${negative ? '-' : ''}${whole}.${fraction}`
}

// Format cents for display, 10025 becomes 100.25
export function formatCents(value: Cents | number): string {
  const negative = value < 0
  const abs = Math.abs(value)
  return `${negative ? '-' : ''}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, '0')}`
}

// JSON numbers cannot hold base units safely, so the wire format is a string
export function serializeAmount(value: TokenAmount | bigint): string {
  return value.toString()
}

export function deserializeAmount(value: string): TokenAmount {
  if (!/^\d+$/.test(value)) {
    throw new RangeError(`invalid base-unit amount: ${value}`)
  }
  return tokenAmount(BigInt(value))
}
