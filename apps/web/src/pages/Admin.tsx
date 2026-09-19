import { useQuery } from '@tanstack/react-query'
import type React from 'react'
import { useState } from 'react'
import { Amount } from '../components/Amount'
import {
  api,
  type Finding,
  type NetworkFloat,
  type Reconciliation,
  type UnattributedHolder,
} from '../lib/api'

// What ACME owes.
//
// Not every holder is a user. Fees collected by the protocol are revenue, and
// redeemed tokens rest briefly with the issuer before they are burned, folding
// either into "user liabilities" would overstate what is actually redeemable.
// The buckets must add up to the supply on chain, and that is checked here
// rather than assumed.
export function Admin({ onClose }: { onClose: () => void }): React.ReactElement {
  // The reserve lives on the reconcile endpoint, which also feeds the checks
  // below. One query, so the two cannot disagree about the same moment.
  const check = useQuery({
    queryKey: ['reconcile'],
    queryFn: api.reconcile,
    refetchInterval: 30_000,
  })

  const liabilities = useQuery({
    queryKey: ['liabilities'],
    queryFn: api.liabilities,
    refetchInterval: 60_000,
  })

  // The sheet needs this, not just the section below it: the gas float is an
  // asset and what has been spent on gas is where the equity went
  const float = useQuery({ queryKey: ['float'], queryFn: api.float, refetchInterval: 60_000 })

  if (liabilities.error) {
    return (
      <>
        <h1 className="title">Liabilities</h1>
        <p className="notice error" role="alert">
          {liabilities.error.message}
        </p>
        <div className="actions">
          <button type="button" onClick={onClose}>
            Back
          </button>
        </div>
      </>
    )
  }

  const data = liabilities.data

  return (
    <>
      <h1 className="title">Liabilities</h1>
      <p className="lede">Every AcmeUSD in existence is a claim on ACME. This is who holds them.</p>

      {!data && <p className="empty">Loading…</p>}

      {data && (
        <>
          <BalanceSheet
            data={data}
            reserveCents={check.data?.reserveCents ?? '0'}
            float={float.data}
          />

          {BigInt(data.unattributed) > 0n && <Unattributed />}

          <Checks check={check} />
        </>
      )}

      <div className="actions">
        <button type="button" onClick={onClose}>
          Back to account
        </button>
      </div>
    </>
  )
}

// Assets against liabilities and equity. Both sides are derived from the same
// supply, so they cannot disagree unless something is wrong
function BalanceSheet({
  data,
  reserveCents,
  float,
}: {
  data: {
    retail: string
    business: string
    unverified: string
    feeManager: string
    issuer: string
    unattributed: string
    total: string
  }
  reserveCents: string
  float: NetworkFloat | undefined
}): React.ReactElement {
  // Cents to base units. Six decimals against two, so four zeros.
  const reserve = BigInt(reserveCents) * 10_000n

  // An asset: without it the next mint cannot land, whatever the reserve holds
  const gas = BigInt(float?.held ?? '0')
  const assets = reserve + gas

  const customers = BigInt(data.retail) + BigInt(data.business) + BigInt(data.unverified)
  // A claim on us, held by the network rather than a customer. Not revenue
  const network = BigInt(data.feeManager)
  const liabilities = customers + BigInt(data.unattributed) + BigInt(data.issuer) + network

  // Revenue must be recorded, never derived: unbacked supply looks the same
  // as a kept fee, so deriving it would absorb the hole and always balance
  const spent = BigInt(float?.spent ?? '0')
  const contributed = gas + spent
  const retained = -spent
  const equity = contributed + retained

  const claimed = liabilities + equity
  const balances = assets === claimed

  return (
    <>
      <h2 className="section-title">Balance sheet</h2>

      {/* Report form, one column. Two columns put a short asset side against
          a long claims side and left half the sheet empty. Line items sit in
          the inner column and section totals in the outer one, which is what
          lets the grand total line up with the totals it sums. */}
      <div className="sheet">
        <h3 className="sheet-heading">Assets</h3>
        <ul className="ledger">
          <Row label="Dollar reserve" hint="backs every token" amount={reserve} />
          <Row
            label="Gas float"
            hint={float?.token ?? 'pathUSD'}
            amount={gas}
            parts={(float?.accounts ?? []).map(
              (account) => [account.role, account.balance] as [string, string],
            )}
            last
          />
        </ul>
        <Total label="Total assets" amount={assets} />

        <h3 className="sheet-heading sheet-group">Liabilities</h3>
        <ul className="ledger">
          {/* One line, with the split under it. A row each made this the same
              kind of claim twice over. */}
          <Row
            label="Customer accounts"
            hint="redeemable today"
            amount={customers}
            parts={[
              ['personal', data.retail],
              ['business', data.business],
              ...(BigInt(data.unverified) > 0n
                ? ([['not yet classified', data.unverified]] as [string, string][])
                : []),
            ]}
          />
          {BigInt(data.unattributed) > 0n && (
            <Row
              label="Held outside our records"
              hint="no account on file"
              amount={data.unattributed}
            />
          )}
          {BigInt(data.issuer) > 0n && (
            <Row
              label="Redemptions in progress"
              hint="received, not yet burned"
              amount={data.issuer}
            />
          )}
          {network > 0n && (
            <Row
              label="Fees held by the network"
              hint="spent, still redeemable"
              amount={network}
              last
            />
          )}
        </ul>
        <Total label="Total liabilities" amount={liabilities} />

        <h3 className="sheet-heading sheet-group">Equity</h3>
        <ul className="ledger">
          <Row
            label="Contributed capital"
            hint={`${float?.token ?? 'pathUSD'} funded in`}
            amount={contributed}
          />
          <Row
            label={retained < 0n ? 'Accumulated deficit' : 'Retained earnings'}
            hint="gas, against no revenue of our own"
            amount={retained}
            last
          />
        </ul>
        <Total label="Total equity" amount={equity} />

        <Total label="Total liabilities and equity" amount={claimed} grand />
      </div>

      {/* One shape either way. The agreeing version had no border and sat
          flush, the differing one carried a border and padding, so the sentence
          moved seventeen pixels depending on whether the books balanced. */}
      <p
        className={`notice sheet-verdict ${balances ? 'agrees' : 'error'}`}
        role={balances ? undefined : 'alert'}
      >
        {balances
          ? 'Both sides agree. Every dollar held is accounted for as a claim or as earnings.'
          : `The two sides differ by ${(Number(assets - claimed) / 1e6).toFixed(6)} AcmeUSD. Investigate before issuing more.`}
      </p>
    </>
  )
}

function Row({
  label,
  hint,
  amount,
  parts,
  last,
  strong,
}: {
  label: string
  hint: string
  amount: string | bigint
  // What the figure is made of, when the split is worth reporting but does not
  // deserve a line of its own
  parts?: [string, string | bigint][]
  // The last item before a total, which carries the rule that closes the group
  last?: boolean
  strong?: boolean
}): React.ReactElement {
  return (
    <li className={last ? 'before-total' : undefined}>
      <span className="entry-what" style={strong ? { fontWeight: 700 } : undefined}>
        {label}
        <span className="row-hint">{hint}</span>
      </span>
      <span className="entry-amount line-amount">
        <Amount base={amount} exact />
      </span>
      <span className="entry-amount total-amount" />
      <span className="entry-when">
        {parts && (
          <span className="row-parts">
            {parts.map(([name, value]) => (
              <span key={name}>
                {name} <Amount base={value} exact />
              </span>
            ))}
          </span>
        )}
      </span>
    </li>
  )
}

// The addresses behind the unattributed total.
//
// The bucket says tokens are held outside our flows. It does not say by whom,
// how much each, or whether it is one address or fifty, which is the difference
// between "someone paid a friend" and "something is wrong".
function Unattributed(): React.ReactElement | null {
  const [open, setOpen] = useState(false)
  const holders = useQuery({
    queryKey: ['unattributed'],
    queryFn: api.unattributed,
    enabled: open,
  })

  if (!open) {
    return (
      <button type="button" className="link" onClick={() => setOpen(true)}>
        Show these addresses
      </button>
    )
  }

  if (holders.error) {
    return (
      <p className="notice error" role="alert">
        {holders.error.message}
      </p>
    )
  }

  if (!holders.data) {
    return <p className="empty">Loading…</p>
  }

  if (holders.data.holders.length === 0) {
    return <p className="hint">No unattributed holders.</p>
  }

  return (
    <ul className="ledger">
      {holders.data.holders.map((holder) => (
        <Holder key={holder.address} holder={holder} />
      ))}
    </ul>
  )
}

function Holder({ holder }: { holder: UnattributedHolder }): React.ReactElement {
  const seen = holder.lastSeen ? new Date(holder.lastSeen).toLocaleDateString() : 'unknown'
  return (
    <li>
      <span className="entry-what mono">{holder.address}</span>
      <span className="entry-amount">
        <Amount base={holder.balance} exact />
      </span>
      <span className="entry-when">
        {holder.transfers} movement{holder.transfers === 1 ? '' : 's'}, last {seen}
      </span>
    </li>
  )
}

// What the reconciler found.
//
// Every defect so far left the system working and silent, so an admin needs to
// see that the checks ran and came back empty, not merely see nothing.
function Checks({
  check,
}: {
  check: { data?: Reconciliation | undefined; error: Error | null }
}): React.ReactElement {
  return (
    <>
      <h2 className="section-title">Checks</h2>
      {check.error && (
        <p className="notice error" role="alert">
          {check.error.message}
        </p>
      )}
      {!check.data && !check.error && <p className="empty">Running…</p>}
      {check.data?.ok && (
        <p className="hint">
          All checks passed at {new Date(check.data.checkedAt).toLocaleTimeString()}.
        </p>
      )}
      {check.data && !check.data.ok && (
        <ul className="findings">
          {check.data.findings.map((finding) => (
            <FindingRow key={finding.kind} finding={finding} />
          ))}
        </ul>
      )}
    </>
  )
}

function FindingRow({ finding }: { finding: Finding }): React.ReactElement {
  return (
    <li className={finding.severity === 'critical' ? 'finding critical' : 'finding'}>
      <span className="finding-severity">
        {finding.severity === 'critical' ? 'Critical' : 'Warning'}
      </span>
      <span className="finding-summary">{finding.summary}</span>
      {finding.amount && finding.amount !== '0' && (
        <span className="finding-amount">
          <Amount base={finding.amount} exact />
        </span>
      )}
    </li>
  )
}

// A section total, in the outer column. Keeping line items and totals in
// separate columns is what lets the grand total line up with what it sums.
function Total({
  label,
  amount,
  grand,
}: {
  label: string
  amount: bigint
  grand?: boolean
}): React.ReactElement {
  return (
    <p className={`sheet-total${grand ? ' sheet-grand' : ''}`}>
      <span>{label}</span>
      <span className="line-amount" />
      <span className="total-amount">
        <Amount base={amount} exact />
      </span>
    </p>
  )
}
