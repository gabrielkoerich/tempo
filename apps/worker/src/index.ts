// Confirmation is push, not poll. getLogs only closes gaps, because a socket
// that drops silently is the one failure a subscription cannot report itself.
// Holds the issuer key only, so it cannot grant roles or pause.

import {
  collectExpiredKv,
  collectExpiredRateLimits,
  createDatabase,
  publishChange,
  withSweepLock,
} from '@acme/db'
import { CONFIRMATIONS, PATH_USD } from '@acme/shared/chain'
import { readDeployment } from '@acme/shared/deployment'
import { createLogger } from '@acme/shared/log'
import { memoKeys, requireMemoSecret } from '@acme/shared/memo'
import type { Address } from 'viem'
import { type Burner, expireOfframps, processOfframps, resolveStaleBurns } from './burner.js'
import { createChainClients } from './chain.js'
import { auditWindow, decodeLogs, ingest, ingestRange, readCursor } from './indexer.js'
import { expireUnpaidOnramps, type Minter, processOnramps, resolveStale } from './minter.js'

const log = createLogger('worker')

const databaseUrl = process.env.DATABASE_URL
if (!databaseUrl) {
  throw new Error('missing DATABASE_URL')
}
const issuerPrivateKey = process.env.ISSUER_PRIVATE_KEY
if (!issuerPrivateKey) {
  throw new Error('missing ISSUER_PRIVATE_KEY (run: bun run keys)')
}

if (process.env.ADMIN_PRIVATE_KEY) {
  // Nothing running should hold this. It is an operator key, used from the CLI
  log.warn('ADMIN_PRIVATE_KEY is set on a server; it belongs only to the operator')
}

const rpcUrl = process.env.TEMPO_RPC_URL ?? 'https://rpc.moderato.tempo.xyz'
// How often to sweep for anything the socket missed
const SAFETY_SWEEP_MS = 60_000
// Fallback cadence for pending work, in case a NOTIFY is missed
const WORK_POLL_MS = 3_000
// Blocks to look back when there is no cursor and no recorded deploy block
const COLD_START_LOOKBACK = 50_000n
// How often to re-read recent history, and how far back to go
const AUDIT_INTERVAL_MS = 10 * 60_000
// Rows expire over hours and nothing reads one once it has, so collecting is
// housekeeping rather than work. In the work loop it ran every three seconds,
// which is a delete against two hot tables twelve hundred times an hour to
// reclaim what a day produces.
const COLLECT_INTERVAL_MS = 15 * 60_000
const AUDIT_WINDOW = 1_000n

const { db, sql: pg } = createDatabase(databaseUrl)

const deployment = readDeployment()
const keys = memoKeys(requireMemoSecret())
const tokenAddress = deployment.tokenAddress

if (!tokenAddress) {
  log.error('missing ACME_USD_ADDRESS, run: acme token:create')
  log.error('worker will idle until one exists.')
}

const clients = createChainClients({
  rpcUrl,
  issuerPrivateKey: issuerPrivateKey as `0x${string}`,
  feeToken: PATH_USD,
})

// What the network charged us for a transaction, in pathUSD base units.
//
// Gas is priced in 18-decimal terms and TIP-20 tokens carry six, which is the
// same scaling the send screen applies to quote a fee. Undefined rather than
// zero when a receipt does not carry it, so an unrecorded cost is
// distinguishable from one that was free.
function feeFromReceipt(receipt: {
  gasUsed?: bigint
  effectiveGasPrice?: bigint
}): bigint | undefined {
  if (receipt.gasUsed === undefined || receipt.effectiveGasPrice === undefined) {
    return undefined
  }
  return (receipt.gasUsed * receipt.effectiveGasPrice) / 10n ** 12n
}

// validBefore comes from the deadline already committed, so an unobserved
// outcome stays resolvable
const minter: Minter = {
  async mintWithMemo({ token, to, amount, memo, validBefore }) {
    const result = await clients.http.token.mintSync({
      token,
      to,
      amount,
      memo,
      validBefore,
    })
    return {
      transactionHash: result.receipt.transactionHash,
      status: result.receipt.status === 'success' ? 'success' : 'reverted',
      feePaid: feeFromReceipt(result.receipt),
    }
  },
}

// Burning needs ISSUER_ROLE over the caller's own balance, so redemptions go to the issuer
const burner: Burner = {
  async burnWithMemo({ token, amount, memo, validBefore }) {
    const result = await clients.http.token.burnSync({ token, amount, memo, validBefore })
    return {
      transactionHash: result.receipt.transactionHash,
      status: result.receipt.status === 'success' ? 'success' : 'reverted',
      feePaid: feeFromReceipt(result.receipt),
    }
  },
}

log.info('worker started')
log.info(`  issuer ${clients.account.address}`)
log.info(`  rpc    ${rpcUrl}`)
log.info(`  token  ${tokenAddress ?? '(none yet)'}`)

// Catch up from wherever we left off to the confirmed head
async function catchUp(token: Address): Promise<void> {
  const head = await clients.http.getBlockNumber()
  const target = head - BigInt(CONFIRMATIONS)

  const cursor = await readCursor(db)
  const deployBlock = deployment.fromBlock
  const from = cursor !== null ? cursor + 1n : (deployBlock ?? target - COLD_START_LOOKBACK)

  if (from > target) {
    return
  }
  const { events } = await ingestRange(db, clients.http, token, keys, from, target)
  if (events > 0) {
    log.info(`backfilled ${events} event(s) through block ${target}`)
  }
}

// Re-read recent history even though the cursor has passed it.
//
// `catchUp` only ever moves forward, so anything already indexed is never
// looked at again. That is fine until a block is reorged away or a log is
// missed, and then the bad row sits there until somebody runs `acme replay`.
// Re-reading a trailing window makes that repair automatic, because a confirmed
// read is authoritative: rows in the range the chain no longer reports are
// deleted, and the cursor refuses to rewind.
//
// It is cheap. One `getLogs` over a window of blocks that almost always returns
// exactly what we already hold, so the usual outcome is no writes at all.
async function audit(token: Address): Promise<void> {
  const head = await clients.http.getBlockNumber()
  const range = auditWindow(head, CONFIRMATIONS, AUDIT_WINDOW)
  if (!range) {
    return
  }
  const { events } = await ingestRange(db, clients.http, token, keys, range.from, range.to)
  log.info(`audit: re-read blocks ${range.from}..${range.to}, ${events} event(s) present`)
}

let stopping = false

// SKIP LOCKED guards against other workers, this flag against racing ourselves
let working = false
// Tell whoever is watching that something of theirs moved.
//
// One hook covers most of it: an intent that settles produces a chain event
// carrying the user's address, so mints, redemption deposits, transfers and
// fees all pass through here. A payout does not, because its burn moves from
// the issuer to the zero address and names the user nowhere, so the burner
// announces that one itself.
async function announce(events: readonly { fromAddress: string; toAddress: string }[]) {
  const addresses = new Set<string>()
  for (const event of events) {
    addresses.add(event.fromAddress.toLowerCase())
    addresses.add(event.toAddress.toLowerCase())
  }
  addresses.delete(`0x${'0'.repeat(40)}`)

  for (const address of addresses) {
    await publishChange(pg, {
      address,
      kinds: ['balance', 'activity', 'onramps', 'offramps'],
    })
  }
}

// Expired sessions, and rate limit windows nobody will read again. Neither
// affects correctness, which is exactly why the kv sweep went years of rows
// without anyone noticing it was never called.
async function collect() {
  const [sessions, windows] = await Promise.all([
    collectExpiredKv(db),
    collectExpiredRateLimits(db),
  ])
  if (sessions > 0 || windows > 0) {
    log.info('collected expired rows', { sessions, windows })
  }
}

async function runWork(token: Address) {
  if (working || stopping) {
    return
  }
  working = true
  try {
    const minted = await processOnramps(db, minter, token, keys)
    if (minted > 0) {
      log.info(`minted ${minted} onramp(s)`)
    }
    const { recovered, retryable } = await resolveStale(db)
    if (recovered > 0 || retryable > 0) {
      log.info(`resolved stale mints: ${recovered} landed, ${retryable} retryable`)
    }

    const redemptions = await processOfframps(
      db,
      burner,
      token,
      clients.account.address,
      keys,
      5,
      (senderAddress) =>
        publishChange(pg, {
          address: senderAddress.toLowerCase(),
          kinds: ['balance', 'activity', 'offramps'],
        }),
    )
    if (redemptions.detected + redemptions.burned + redemptions.paid > 0) {
      log.info(
        `redemptions: ${redemptions.detected} detected, ${redemptions.burned} burned, ${redemptions.paid} paid`,
      )
    }

    const unpaid = await expireUnpaidOnramps(db)
    if (unpaid > 0) {
      log.info('expired onramps that were never paid', { count: unpaid })
    }

    const staleBurns = await resolveStaleBurns(db)
    if (staleBurns.recovered > 0 || staleBurns.retryable > 0) {
      log.info(
        `resolved stale burns: ${staleBurns.recovered} landed, ${staleBurns.retryable} retryable`,
      )
    }

    const expired = await expireOfframps(db)
    if (expired > 0) {
      log.info(`expired ${expired} unfunded redemption(s)`)
    }
  } catch (error) {
    log.error('work loop failed', { error: error })
  } finally {
    working = false
  }
}

async function main(token: Address) {
  await catchUp(token)

  // The cursor advances to the block we just saw, so a restart resumes correctly
  // No `event` filter on purpose. A TIP-20 memo travels on `TransferWithMemo`,
  // a *separate* log from the `Transfer` that moves the balance, so filtering
  // to Transfer delivers the movement without the memo that identifies which
  // intent it belongs to. Every log for the token is needed to pair them.
  const unwatch = clients.socket.watchEvent({
    address: token,
    onLogs: async (logs: readonly unknown[]) => {
      try {
        const events = decodeLogs(logs as never, token, keys)
        if (events.length === 0) {
          return
        }
        const blockTimes = new Map<bigint, Date>()
        for (const blockNumber of new Set(events.map((event) => event.blockNumber))) {
          const block = await clients.http.getBlock({ blockNumber })
          blockTimes.set(blockNumber, new Date(Number(block.timestamp) * 1000))
        }
        const highest = events.reduce(
          (max, event) => (event.blockNumber > max ? event.blockNumber : max),
          0n,
        )
        // null: the sweep owns the cursor, see ingest
        await ingest(db, events, null, blockTimes)
        await announce(events)
        log.info(`live: ${events.length} event(s) at block ${highest}`)
      } catch (error) {
        // One bad batch must not kill the subscription, the sweep re-reads it
        log.error('live ingest failed', { error: error })
      }
    },
    onError: (error) => log.error('subscription error', { error: error.message }),
  })

  // The socket cannot report its own silence, so sweep on an interval
  // Both passes rewrite a block range, so only one may run at a time. The lock
  // also covers a pass that outlives its own interval.
  const sweep = setInterval(() => {
    if (stopping) {
      return
    }
    withSweepLock(pg, () => catchUp(token)).catch((error) =>
      log.error('safety sweep failed', { error: error }),
    )
  }, SAFETY_SWEEP_MS)

  const collector = setInterval(() => {
    if (stopping) {
      return
    }
    collect().catch((error) => log.error('collection failed', { error: error }))
  }, COLLECT_INTERVAL_MS)

  // Repair anything already indexed, which the forward-only sweep cannot see
  const auditor = setInterval(() => {
    if (stopping) {
      return
    }
    withSweepLock(pg, () => audit(token)).catch((error) =>
      log.error('audit failed', { error: error }),
    )
  }, AUDIT_INTERVAL_MS)

  // Wake on NOTIFY so the user does not wait a poll interval for their money
  await pg.listen('onramp', () => {
    runWork(token).catch((error) => log.error('notify-triggered work failed', { error: error }))
  })

  // A missed NOTIFY must not leave an intent stuck
  const work = setInterval(() => {
    runWork(token).catch((error) => log.error('work tick failed', { error: error }))
  }, WORK_POLL_MS)

  await runWork(token)
  await collect().catch((error) => log.error('collection failed', { error: error }))

  const shutdown = async () => {
    if (stopping) {
      return
    }
    stopping = true
    log.info('shutting down')
    clearInterval(sweep)
    clearInterval(auditor)
    clearInterval(collector)
    clearInterval(work)
    unwatch()
    await pg.end()
    process.exit(0)
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
}

if (tokenAddress) {
  await main(tokenAddress)
} else {
  // Idle rather than crash-loop, the stack is usable before a token exists
  setInterval(() => {}, 1 << 30)
}
