// State machines for onramp and offramp.
//
// A database transaction and a blockchain transaction cannot be committed
// atomically, so every flow here is a sequence of durable states where each
// transition is committed *before* the side effect it authorizes. A crash
// therefore always lands on a state that says what has and has not happened,
// and the worker resumes from it.
//
// Transitions are declared rather than implied by scattered `if`s so that
// "which states can follow this one" is a fact with a test, not a reading of
// the code.

export type OnrampStatus =
  | 'created'
  | 'payment_authorized'
  | 'mint_pending'
  | 'minted'
  | 'payment_failed'
  | 'mint_failed'
  | 'expired'

export type OfframpStatus =
  | 'created'
  | 'awaiting_transfer'
  | 'transfer_detected'
  | 'burn_pending'
  | 'burned'
  | 'payout_sent'
  | 'burn_failed'
  | 'expired'

// Onramp. Money arrives before tokens exist, never the other way round:
// `payment_authorized` must be committed before a mint is attempted, so a mint
// can never precede the dollars that back it.
const ONRAMP: Record<OnrampStatus, readonly OnrampStatus[]> = {
  created: ['payment_authorized', 'payment_failed', 'expired'],
  // The mint has been authorized by a settled payment but not yet submitted
  payment_authorized: ['mint_pending', 'expired'],
  // A transaction has been signed and recorded. Its outcome is not yet known
  mint_pending: ['minted', 'mint_failed'],
  // Retryable: the tokens were never created, so trying again cannot double
  mint_failed: ['mint_pending', 'expired'],
  minted: [],
  payment_failed: [],
  expired: [],
}

// Offramp. Tokens are burned before dollars leave, never the other way
// round: `burned` must be committed before a payout is attempted, so ACME can
// never pay out against supply that still exists.
const OFFRAMP: Record<OfframpStatus, readonly OfframpStatus[]> = {
  created: ['awaiting_transfer', 'expired'],
  // Waiting for the user's transfer to the issuer, matched by memo
  awaiting_transfer: ['transfer_detected', 'expired'],
  transfer_detected: ['burn_pending'],
  burn_pending: ['burned', 'burn_failed'],
  // Retryable: the tokens are held by the issuer and still exist
  burn_failed: ['burn_pending'],
  burned: ['payout_sent'],
  payout_sent: [],
  expired: [],
}

export function canTransitionOnramp(from: OnrampStatus, to: OnrampStatus): boolean {
  return ONRAMP[from].includes(to)
}

export function canTransitionOfframp(from: OfframpStatus, to: OfframpStatus): boolean {
  return OFFRAMP[from].includes(to)
}

export function assertOnrampTransition(from: OnrampStatus, to: OnrampStatus): void {
  if (!canTransitionOnramp(from, to)) {
    throw new Error(`illegal onramp transition: ${from} -> ${to}`)
  }
}

export function assertOfframpTransition(from: OfframpStatus, to: OfframpStatus): void {
  if (!canTransitionOfframp(from, to)) {
    throw new Error(`illegal offramp transition: ${from} -> ${to}`)
  }
}

// Terminal states never change again, so nothing may follow them
export function isTerminalOnramp(status: OnrampStatus): boolean {
  return ONRAMP[status].length === 0
}

export function isTerminalOfframp(status: OfframpStatus): boolean {
  return OFFRAMP[status].length === 0
}

// States the worker should pick up and drive forward
export const ONRAMP_WORK: readonly OnrampStatus[] = ['payment_authorized', 'mint_failed']
export const OFFRAMP_WORK: readonly OfframpStatus[] = ['transfer_detected', 'burn_failed', 'burned']

// States whose outcome is unknown until the chain says otherwise
export const ONRAMP_IN_FLIGHT: readonly OnrampStatus[] = ['mint_pending']
export const OFFRAMP_IN_FLIGHT: readonly OfframpStatus[] = ['burn_pending']

export { OFFRAMP as offrampTransitions, ONRAMP as onrampTransitions }
