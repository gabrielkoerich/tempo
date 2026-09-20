import type React from 'react'
import { copy } from '../copy'
import type { Offramp } from '../lib/api'
import { friendlyChainError } from '../lib/errors'
import { Amount } from './Amount'

// Nothing is expected to move again in these two
const STALLED: Offramp['status'][] = ['expired', 'burn_failed']

// Waiting on the person, not on us. Closing the wallet leaves a redemption
// here, and a spinner would claim work was happening when the next move is
// theirs.
//
// `awaiting_transfer` means two things though: before they send, it is their
// move; after, the transfer is on chain and we are waiting to see it. Only
// `funded` can tell those apart, because the status does not change until the
// indexer catches up.
const YOURS: Offramp['status'][] = ['created', 'awaiting_transfer']

export type Steps = {
  sentTokens: boolean
  burned: boolean
  done: boolean
  // The step being worked on right now, or null when nothing is. Three spinners
  // on a stalled redemption would say exactly what a working one says
  working: 0 | 1 | 2 | null
}

export function stepsFor(status: Offramp['status'], funded = false): Steps {
  const done = status === 'payout_sent'
  const sentTokens = status !== 'awaiting_transfer' && status !== 'expired'
  const burned = status === 'burned' || done

  if (STALLED.includes(status)) {
    return { sentTokens, burned, done, working: null }
  }
  // Sent, but not indexed yet. This is the slow part, and it looked idle
  if (funded && status === 'awaiting_transfer') {
    return { sentTokens, burned, done, working: 0 }
  }
  if (YOURS.includes(status)) {
    return { sentTokens, burned, done, working: null }
  }
  const working = !sentTokens ? 0 : !burned ? 1 : !done ? 2 : null
  return { sentTokens, burned, done, working }
}

export function RedemptionProgress({
  offramp,
  explorer,
  onClose,
  onFund,
  funding,
  funded,
  fundError,
}: {
  offramp: Offramp
  explorer: string
  onClose: () => void
  // Sending the tokens for a quote that already exists
  onFund?: () => void
  funding?: boolean
  // A transfer has already left this tab, confirmed or not
  funded?: boolean
  fundError?: Error | null
}): React.ReactElement {
  const { sentTokens, burned, done, working } = stepsFor(
    offramp.status,
    funded || Boolean(offramp.depositTxHash),
  )
  const yours = YOURS.includes(offramp.status)

  return (
    <>
      <h1 className="title">{done ? 'Cashed out' : yours ? 'One step left' : 'Cashing out'}</h1>
      <p className="lede">
        <Amount base={offramp.receivedAmount ?? offramp.amount} /> AcmeUSD for $
        {(offramp.usdCents / 100).toFixed(2)}
      </p>

      <ol className="ledger" style={{ marginTop: '2rem' }}>
        {/* Present tense until it has happened. A step that says "Tokens sent"
            while nothing has been sent is the page asserting the thing it is
            waiting for. */}
        <Step
          doing="Sending tokens to ACME"
          did="Tokens sent to ACME"
          done={sentTokens}
          active={working === 0}
          txHash={offramp.depositTxHash}
          explorer={explorer}
        />
        <Step
          doing="Burning tokens"
          did="Tokens burned"
          done={burned}
          active={working === 1}
          txHash={offramp.burnTxHash}
          explorer={explorer}
        />
        <Step doing="Releasing payment" did="Payment released" done={done} active={working === 2} />
      </ol>

      {/* `funded` is this component's own mutation state, so navigating away and
          back loses it and the button returns while the status still lags.
          `depositTxHash` is the durable answer, and matches what the server
          refuses on. Both, because the hash is null in the window between
          signing and the worker indexing it. */}
      {yours && onFund && !funded && !offramp.depositTxHash && (
        <>
          <p className="hint">
            Nothing has been sent yet, and nothing has been charged. This quote is good until{' '}
            {new Date(offramp.expiresAt).toLocaleTimeString(undefined, {
              hour: 'numeric',
              minute: '2-digit',
            })}
            .
          </p>
          <div className="actions">
            <button type="button" onClick={onFund} disabled={funding}>
              {funding ? 'Waiting for your wallet…' : 'Send the tokens'}
            </button>
            <button className="secondary" type="button" onClick={onClose}>
              Not now
            </button>
          </div>
          {fundError && (
            <p className="notice error" role="alert">
              {friendlyChainError(fundError)}
            </p>
          )}
        </>
      )}

      {!burned && sentTokens && <p className="hint">{copy.cashOut.ordering}</p>}
      {offramp.error && (
        <p className="notice error" role="alert">
          {offramp.error}
        </p>
      )}

      {!yours && (
        <div className="actions">
          <button type="button" onClick={onClose}>
            {done ? 'Back to account' : 'Close'}
          </button>
        </div>
      )}
    </>
  )
}

function Step({
  doing,
  did,
  done,
  active = false,
  txHash,
  explorer,
}: {
  doing: string
  did: string
  done: boolean
  active?: boolean
  txHash?: string | null
  explorer?: string
}): React.ReactElement {
  return (
    <li>
      <span className="entry-what">{done ? did : doing}</span>
      <span
        className="entry-amount"
        role="status"
        style={done ? { color: 'var(--credit)' } : undefined}
        aria-label={done ? 'done' : active ? 'in progress' : 'waiting'}
      >
        {done ? '✓' : active ? <span className="spinner" aria-hidden="true" /> : '·'}
      </span>
      <span className="entry-when">
        {txHash && explorer ? (
          <a href={`${explorer}/tx/${txHash}`} target="_blank" rel="noreferrer">
            view on explorer
          </a>
        ) : done ? (
          ''
        ) : active ? (
          'in progress'
        ) : (
          'waiting'
        )}
      </span>
    </li>
  )
}
