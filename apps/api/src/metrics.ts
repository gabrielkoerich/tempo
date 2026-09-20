import { type Database, indexerCursor, offramps, onramps } from '@acme/db'
import { reconcile } from '@acme/ledger/reconcile'
import { and, count, eq, isNotNull, sql } from 'drizzle-orm'
import type { Address } from 'viem'

// Prometheus exposition for Fly's managed scraper.
//
// Fly keeps logs for a short window and offers no alerting on them, but it runs
// a Prometheus that scrapes each machine over the private network. So anything
// worth waking someone for has to be a metric, not a log line.
//
// What is exported is chosen by that standard: every series here either answers
// "is supply still backed" or "is the system still processing". Counts that are
// merely interesting are left out, because a dashboard nobody can act on is
// indistinguishable from noise.

type Metric = { name: string; help: string; type: 'gauge' | 'counter'; samples: Sample[] }
type Sample = { labels?: Record<string, string>; value: number }

function render(metrics: Metric[]): string {
  const lines: string[] = []
  for (const metric of metrics) {
    lines.push(`# HELP ${metric.name} ${metric.help}`)
    lines.push(`# TYPE ${metric.name} ${metric.type}`)
    for (const sample of metric.samples) {
      const labels = sample.labels
        ? `{${Object.entries(sample.labels)
            .map(([key, value]) => `${key}="${escapeLabel(value)}"`)
            .join(',')}}`
        : ''
      lines.push(`${metric.name}${labels} ${sample.value}`)
    }
  }
  return `${lines.join('\n')}\n`
}

function escapeLabel(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, ' ')
}

// Base units are up to 18 digits, well past what a float holds exactly. Prometheus
// samples are float64 regardless, so scale to whole tokens where the loss is
// meaningless rather than exporting a silently wrong integer.
function toTokens(base: bigint): number {
  return Number(base) / 1e6
}

export async function collect(
  db: Database,
  input: { issuerAddress: Address; chainSupply: bigint; chainHead: bigint },
): Promise<string> {
  const [check, cursor, onrampCounts, offrampCounts] = await Promise.all([
    reconcile(db, { issuerAddress: input.issuerAddress, chainSupply: input.chainSupply }),
    db.select({ lastBlock: indexerCursor.lastBlock }).from(indexerCursor),
    db.select({ status: onramps.status, n: count() }).from(onramps).groupBy(onramps.status),
    db.select({ status: offramps.status, n: count() }).from(offramps).groupBy(offramps.status),
  ])

  const lastBlock = cursor[0]?.lastBlock ?? 0n
  // How far behind the chain we are. This is the one number that says whether
  // anything else here can be trusted: a stalled indexer makes every balance
  // stale while reporting no error at all.
  const lag = lastBlock > 0n && input.chainHead > lastBlock ? input.chainHead - lastBlock : 0n

  const [stuckPayouts] = await db
    .select({ n: count() })
    .from(offramps)
    .where(and(eq(offramps.status, 'burned'), isNotNull(offramps.burnTxHash)))

  const [exhausted] = await db
    .select({ n: count() })
    .from(onramps)
    .where(and(eq(onramps.status, 'mint_failed'), sql`${onramps.attempts} >= 5`))

  return render([
    {
      name: 'acme_reserve_cents',
      help: 'Dollars held, from the ledger. The backing for all supply.',
      type: 'gauge',
      samples: [{ value: Number(check.reserveCents) }],
    },
    {
      name: 'acme_supply_tokens',
      help: 'AcmeUSD in existence, read from the chain.',
      type: 'gauge',
      samples: [{ value: toTokens(BigInt(check.supply)) }],
    },
    {
      name: 'acme_redeemable_tokens',
      help: 'AcmeUSD held by customers, which they could cash out today.',
      type: 'gauge',
      samples: [{ value: toTokens(BigInt(check.redeemable)) }],
    },
    {
      // The series to alert on. A finding is the reconciler saying the ledger
      // and the chain disagree, which is the only class of problem here that
      // can cost money rather than time.
      name: 'acme_reconcile_findings',
      help: 'Open reconciler findings, by kind and severity.',
      type: 'gauge',
      samples:
        check.findings.length > 0
          ? check.findings.map((finding) => ({
              labels: { kind: finding.kind, severity: finding.severity },
              value: 1,
            }))
          : // Export a zero rather than nothing. An absent series and a healthy
            // system look identical to an alert rule, so absence cannot be the
            // signal for "all clear".
            [{ labels: { kind: 'none', severity: 'none' }, value: 0 }],
    },
    {
      name: 'acme_indexer_lag_blocks',
      help: 'Blocks between the chain head and the confirmed indexer cursor.',
      type: 'gauge',
      samples: [{ value: Number(lag) }],
    },
    {
      name: 'acme_indexer_cursor_block',
      help: 'The last block the indexer has confirmed.',
      type: 'gauge',
      samples: [{ value: Number(lastBlock) }],
    },
    {
      name: 'acme_onramps',
      help: 'Onramp intents by status.',
      type: 'gauge',
      samples: onrampCounts.map((row) => ({ labels: { status: row.status }, value: row.n })),
    },
    {
      name: 'acme_offramps',
      help: 'Redemption intents by status.',
      type: 'gauge',
      samples: offrampCounts.map((row) => ({ labels: { status: row.status }, value: row.n })),
    },
    {
      name: 'acme_onramps_exhausted',
      help: 'Onramps that have given up retrying. The payment was taken.',
      type: 'gauge',
      samples: [{ value: exhausted?.n ?? 0 }],
    },
    {
      name: 'acme_offramps_awaiting_payout',
      help: 'Redemptions burned but not yet paid. The user is out of pocket.',
      type: 'gauge',
      samples: [{ value: stuckPayouts?.n ?? 0 }],
    },
  ])
}
