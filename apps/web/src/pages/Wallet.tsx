import { useInfiniteQuery, useQuery } from '@tanstack/react-query'
import type React from 'react'
import { Amount, shortAddress } from '../components/Amount'
import { type Activity, api, type Me, type Offramp, type Onramp } from '../lib/api'
import { useNearViewport } from '../lib/useNearViewport'
import type { Route, Screen } from '../lib/useScreen'

// Enough to fill a tall window, small enough that the first paint is quick
const PAGE_SIZE = 25

// An onramp whose outcome is still unknown. `payment_failed` and `expired` are
// finished, and a settled one stops appearing at all
const IN_FLIGHT: Onramp['status'][] = [
  'created',
  'payment_authorized',
  'mint_pending',
  'mint_failed',
]

// A redemption we are working on. `awaiting_transfer` waits on the user, so
// nothing we poll for will change until they act
const WORKING: Offramp['status'][] = ['transfer_detected', 'burn_pending', 'burned', 'burn_failed']

// The wallet.
//
// Balance and history come from our indexer, not from an RPC call in the page,
// the browser's only network peer is the API. Fees appear as their own rows
// because on Tempo they are charged on top of a transfer in the same token, so
// folding them into the transfer would misstate both numbers.
// The screens the wallet can send you to. Narrowed from the router's own
// type, so adding a screen cannot leave this list behind.
export type WalletAction = Extract<Screen, 'add' | 'send' | 'cash-out'>

export function Wallet({
  me,
  explorer,
  onAction,
}: {
  me: Me
  explorer: string
  // A screen to move to, or a redemption to reopen by id
  onAction: (action: WalletAction | Route) => void
}): React.ReactElement {
  const balance = useQuery({
    queryKey: ['balance', me.address],
    queryFn: () => api.balance(),
    refetchInterval: 60_000,
  })

  // Activity is paged, because it only ever grows.
  //
  // An account that has been used for a while has hundreds of rows, and asking
  // for all of them made the first paint wait on the longest history. A page
  // arrives, and the next one is fetched when the end of the list comes into
  // view.
  const activity = useInfiniteQuery({
    queryKey: ['activity', me.address],
    queryFn: ({ pageParam }) =>
      api.activity({ limit: PAGE_SIZE, ...(pageParam ? { before: pageParam } : {}) }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    // Only the first page refreshes on its own. Refetching every loaded page on
    // a timer would re-request the whole history the user had scrolled through
    refetchInterval: 60_000,
  })

  const entries = activity.data?.pages.flatMap((page) => page.activity) ?? []

  // Money that has been paid but has not reached the chain yet.
  //
  // Activity is built from indexed chain events, so between taking a payment
  // and the worker's mint confirming there is nothing to show. The balance
  // reads zero and the list reads empty, which is indistinguishable from
  // nothing having happened at all. The payment is real by then, and the user
  // is entitled to see it.
  const pending = useQuery({
    queryKey: ['onramps', me.address],
    queryFn: () => api.onramps(),
    // The stream invalidates this the moment anything settles, so the timer is
    // only here for a stream that dropped. Still faster while something is in
    // flight, because that is when a missed push costs the most.
    refetchInterval: (query) =>
      (query.state.data?.onramps ?? []).some((onramp) => IN_FLIGHT.includes(onramp.status))
        ? 10_000
        : 120_000,
  })

  // Everything but a completed mint, which the chain already reports.
  //
  // `expired` used to be filtered out too, so an intent that was never paid
  // stopped saying "Adding money" by disappearing. From the user's side money
  // they thought they were sending simply went missing from the list. It stays,
  // and it says it did not go through.
  const inFlight = (pending.data?.onramps ?? []).filter((onramp) => onramp.status !== 'minted')

  // Redemptions still in progress.
  //
  // A cash out outlives the tab it was started in: the burn and the payout are
  // the worker's, not the browser's. Closing the page used to be the end of the
  // only view of it. These rows are the way back in.
  const redeeming = useQuery({
    queryKey: ['offramps', me.address],
    queryFn: () => api.offramps(),
    refetchInterval: (query) =>
      (query.state.data?.offramps ?? []).some((offramp) => WORKING.includes(offramp.status))
        ? 10_000
        : 120_000,
  })

  const openRedemptions = (redeeming.data?.offramps ?? []).filter(
    (offramp) => offramp.status !== 'payout_sent' && offramp.status !== 'expired',
  )

  // One list, ordered by when things happened.
  //
  // The two sources were rendered one after the other, so everything still in
  // flight sat above everything on chain regardless of date, and a failure from
  // yesterday appeared above a payment from this morning. A ledger that is not
  // in time order is not a ledger.
  const rows = [
    ...inFlight.map((onramp) => ({
      at: new Date(onramp.createdAt).getTime(),
      node: <Pending key={onramp.id} onramp={onramp} />,
    })),
    ...openRedemptions.map((offramp) => ({
      at: new Date(offramp.createdAt).getTime(),
      node: (
        <Redeeming
          key={offramp.id}
          offramp={offramp}
          onOpen={() => onAction({ screen: 'cash-out', id: offramp.id })}
        />
      ),
    })),
    ...entries.map((entry) => ({
      at: new Date(entry.blockTime).getTime(),
      node: <Entry key={`${entry.txHash}-${entry.logIndex}`} entry={entry} explorer={explorer} />,
    })),
  ].sort((a, b) => b.at - a.at)

  const more = useNearViewport(
    () => activity.fetchNextPage(),
    activity.hasNextPage && !activity.isFetchingNextPage,
  )

  // Sending and redeeming both need a balance to move and a fee to pay from it
  const canSend = BigInt(balance.data?.amount ?? '0') > 0n

  return (
    <>
      <p className="balance amount">
        {balance.data ? (
          <Amount base={balance.data.amount} />
        ) : (
          <span style={{ color: 'var(--ink-faint)' }}>—</span>
        )}
        <span className="unit">AcmeUSD</span>
      </p>
      <p className="balance-note">
        <a href={`${explorer}/address/${me.address}`} target="_blank" rel="noreferrer">
          <span className="address">{shortAddress(me.address)}</span>
        </a>{' '}
        Anyone can verify this balance on the block explorer.
      </p>

      <div className="actions">
        <button type="button" onClick={() => onAction('add')}>
          Add money
        </button>
        <button
          className="secondary"
          type="button"
          onClick={() => onAction('send')}
          disabled={!canSend}
        >
          Send
        </button>
        <button
          className="secondary"
          type="button"
          onClick={() => onAction('cash-out')}
          disabled={!canSend}
        >
          Cash out
        </button>
      </div>

      <h2 className="section-title">Activity</h2>
      {activity.isLoading && <p className="empty">Loading…</p>}
      {activity.data && rows.length === 0 && (
        <p className="empty">Nothing yet. Add money to get started.</p>
      )}
      {rows.length > 0 && (
        <ul className="ledger">
          {/* Both render their own <li>, so they are placed directly. Wrapping
              them would nest a list item inside a list item. */}
          {rows.map((row) => row.node)}
        </ul>
      )}
      {activity.hasNextPage && (
        <div ref={more} className="ledger-more">
          {activity.isFetchingNextPage ? 'Loading…' : ''}
        </div>
      )}
    </>
  )
}

// An onramp the chain has not caught up with yet.
//
// Shown with its real state rather than a spinner, because the states differ in
// what the user should do: waiting is patience, failed is a retry, and a payment
// that failed means no money left their account.
export function Pending({ onramp }: { onramp: Onramp }) {
  // A payment that failed added nothing, so it is not a credit.
  //
  // It rendered as "+25.00" in the same green as money that arrived, which is
  // the list saying the opposite of what happened. A failed row still belongs
  // here, because the attempt is a fact worth seeing, but it is shown as the
  // amount that was attempted rather than as money received.
  const declined = onramp.status === 'payment_failed'
  const expired = onramp.status === 'expired'
  const failed = declined || expired
  const retrying = onramp.status === 'mint_failed'

  return (
    <li className={failed ? 'entry-declined' : 'entry-pending'}>
      <span className="entry-what">{failed ? 'Payment failed' : 'Adding money'}</span>
      <span className="entry-amount">
        <Amount base={onramp.amount} {...(failed ? {} : { signed: 'credit' as const })} />
      </span>
      <span className="entry-when">
        {when(onramp.createdAt)}
        {' · '}
        {expired
          ? 'Not completed in time. Nothing was charged.'
          : declined
            ? (onramp.error ?? 'Nothing was charged.')
            : retrying
              ? 'Payment taken, still issuing. We are retrying.'
              : onramp.status === 'payment_authorized'
                ? 'Payment taken, issuing on chain…'
                : 'Confirming on chain…'}
      </span>
    </li>
  )
}

// A cash out still being worked on, as a row you can click back into.
//
// It is not a chain event, so nothing in the indexed activity will ever show
// it, and the tokens have already left the balance. Without this row the money
// is simply gone from the page until the payout lands.
function Redeeming({
  offramp,
  onOpen,
}: {
  offramp: Offramp
  onOpen: () => void
}): React.ReactElement {
  const failed = offramp.status === 'burn_failed'
  // Quoted and not funded. The tokens are still in the wallet, so signing this
  // as a debit says money left when none did, which is what a failed payment
  // used to do in the other direction.
  const unfunded = offramp.status === 'created' || offramp.status === 'awaiting_transfer'

  return (
    <li className={failed || unfunded ? 'entry-declined' : 'entry-pending'}>
      <span className="entry-what">
        <button className="plain" type="button" onClick={onOpen}>
          {failed ? 'Cash out needs attention' : unfunded ? 'Cash out not finished' : 'Cashing out'}
        </button>
      </span>
      <span className="entry-amount">
        <Amount
          base={BigInt(offramp.receivedAmount ?? offramp.amount)}
          {...(unfunded ? {} : { signed: 'debit' as const })}
        />
      </span>
      <span className="entry-when">
        {when(offramp.createdAt)}
        {' · '}
        {describeOfframp(offramp.status)}
      </span>
    </li>
  )
}

// What is happening to a redemption right now, in the order the steps run
function describeOfframp(status: Offramp['status']): string {
  switch (status) {
    case 'created':
    case 'awaiting_transfer':
      return 'Nothing sent yet. Tap to finish'
    case 'transfer_detected':
      return 'Tokens received, burning…'
    case 'burn_pending':
      return 'Burning on chain…'
    case 'burned':
      return 'Burned, releasing dollars…'
    case 'burn_failed':
      return 'We are looking into it.'
    default:
      return 'In progress…'
  }
}

// One format for every row, whatever produced it.
//
// Pending rows and chain rows each formatted their own date, and the two
// disagreed on the hour: "8:57 AM" next to "08:34 AM" in the same list.
function when(at: string | Date): string {
  return new Date(at).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  })
}

function Entry({ entry, explorer }: { entry: Activity; explorer: string }) {
  // A transfer to your own address moves nothing, so it carries no sign. It
  // used to read as a credit, which said the balance had gone up.
  const signed =
    entry.direction === 'self' ? undefined : entry.direction === 'in' ? 'credit' : 'debit'
  return (
    <li className={entry.kind === 'fee' ? 'entry-fee' : undefined}>
      <span className="entry-what">{describe(entry)}</span>
      <span className="entry-amount">
        <Amount base={entry.amount} {...(signed ? { signed } : {})} />
      </span>
      <span className="entry-when">
        <a href={`${explorer}/tx/${entry.txHash}`} target="_blank" rel="noreferrer">
          {when(entry.blockTime)}
        </a>
      </span>
    </li>
  )
}

// Plain descriptions. A user should not have to know what a mint is
function describe(entry: Activity): string {
  if (entry.kind === 'mint') {
    return 'Added money'
  }
  if (entry.kind === 'burn') {
    return 'Cashed out'
  }
  if (entry.kind === 'fee') {
    return 'Network fee'
  }
  // The tokens leaving for the treasury are the visible half of a cash out. The
  // burn that follows has the issuer as its sender, so it never reaches this
  // list, and without this the whole redemption read as a payment to a stranger.
  if (entry.kind === 'redemption') {
    return 'Cashed out'
  }
  if (entry.direction === 'self') {
    return 'Sent to yourself'
  }
  return entry.direction === 'in'
    ? `From ${shortAddress(entry.counterparty)}`
    : `To ${shortAddress(entry.counterparty)}`
}
