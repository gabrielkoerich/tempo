import { type Database, offramps, submissions } from '@acme/db'
import { PATH_USD } from '@acme/shared/chain'
import { createLogger } from '@acme/shared/log'
import { decodeMemo, type MemoKeys } from '@acme/shared/memo'
import { Handler } from 'accounts/server'
import { eq } from 'drizzle-orm'
import { Hono } from 'hono'
import { type Address, decodeFunctionData, type Hex, http, keccak256 } from 'viem'
import { Account, Transaction } from 'viem/tempo'
import { tempoModerato } from 'viem/tempo/chains'

const log = createLogger('api')

const TRANSFER_WITH_MEMO = [
  {
    name: 'transferWithMemo',
    type: 'function',
    inputs: [
      { name: 'to', type: 'address' },
      { name: 'amount', type: 'uint256' },
      { name: 'memo', type: 'bytes32' },
    ],
    outputs: [{ type: 'bool' }],
    stateMutability: 'nonpayable',
  },
] as const

// RPC methods that submit a signed transaction to the network
const BROADCAST_METHODS = new Set(['eth_sendRawTransaction', 'eth_sendRawTransactionSync'])

// Methods the browser may call through us.
//
// Without this the endpoint is an open Tempo gateway anyone can point at. The
// list covers what wagmi needs to fill, sign, broadcast and confirm a
// transaction, and nothing more.
const ALLOWED_METHODS = new Set([
  ...BROADCAST_METHODS,
  'eth_fillTransaction',
  'eth_signRawTransaction',
  'eth_chainId',
  'eth_blockNumber',
  'eth_call',
  'eth_estimateGas',
  'eth_gasPrice',
  'eth_maxPriorityFeePerGas',
  'eth_feeHistory',
  'eth_getBlockByNumber',
  'eth_getBlockByHash',
  'eth_getTransactionByHash',
  'eth_getTransactionCount',
  'eth_getTransactionReceipt',
  'eth_getLogs',
  'tempo_getNonce',
])

export type RelayDeps = {
  db: Database
  rpcUrl: string
  // Sponsors fees when a user's AcmeUSD cannot cover them
  feePayerPrivateKey?: Hex | undefined
  tokenAddress?: Address | undefined
  memoKeys: MemoKeys
}

// A redemption transfer signed by a wallet that does not own the intent.
//
// The worker already refuses to settle these, but refusing there means the
// tokens have already left the user. A chain transfer cannot be reverted, so
// the only way to give that money back is for an operator to send it back by
// hand. Catching it here costs the user nothing.
//
// This is a guard, not a boundary. Anyone can bypass us and submit straight to
// a public Tempo node, which is why the worker check stays.
export async function wrongSender(
  deps: Pick<RelayDeps, 'db' | 'tokenAddress' | 'memoKeys'>,
  raw: Hex,
): Promise<{ intentId: string; expected: string; actual: string } | null> {
  if (!deps.tokenAddress) {
    return null
  }

  let from: string | undefined
  let calls: readonly { to?: string | null; data?: Hex | undefined }[]
  try {
    const tx = Transaction.deserialize(raw) as {
      from?: string
      calls?: readonly { to?: string | null; data?: Hex | undefined }[]
    }
    from = tx.from
    calls = tx.calls ?? []
  } catch {
    // Not something we can read. The worker is still behind this
    return null
  }
  if (!from) {
    return null
  }

  const token = deps.tokenAddress.toLowerCase()
  for (const call of calls) {
    if (call.to?.toLowerCase() !== token || !call.data) {
      continue
    }

    let memo: Hex
    try {
      const decoded = decodeFunctionData({ abi: TRANSFER_WITH_MEMO, data: call.data })
      memo = decoded.args[2]
    } catch {
      continue
    }

    const intentId = decodeMemo(memo, deps.memoKeys)
    if (!intentId) {
      continue
    }

    const intent = await deps.db.query.offramps.findFirst({
      columns: { id: true, senderAddress: true },
      where: eq(offramps.id, intentId),
    })
    if (intent && intent.senderAddress.toLowerCase() !== from.toLowerCase()) {
      return { intentId, expected: intent.senderAddress, actual: from.toLowerCase() }
    }
  }
  return null
}

// The raw transaction in a broadcast request, if there is one
function rawTransaction(body: unknown): Hex | null {
  const entries: RpcBody[] = Array.isArray(body) ? body : [body as RpcBody]
  for (const entry of entries) {
    if (typeof entry?.method !== 'string' || !BROADCAST_METHODS.has(entry.method)) {
      continue
    }
    const raw = (entry.params as readonly unknown[] | undefined)?.[0]
    if (typeof raw === 'string' && raw.startsWith('0x')) {
      return raw as Hex
    }
  }
  return null
}

type RpcBody = { id?: unknown; method?: unknown; params?: unknown }

// The first disallowed method in a request, or null when all are permitted
function disallowedMethod(body: unknown): string | null {
  const entries: RpcBody[] = Array.isArray(body) ? body : [body as RpcBody]
  for (const entry of entries) {
    const method = entry?.method
    if (typeof method !== 'string') {
      return '<missing method>'
    }
    if (!ALLOWED_METHODS.has(method)) {
      return method
    }
  }
  return null
}

export function createRelay(deps: RelayDeps): Hono {
  const feePayer = deps.feePayerPrivateKey
    ? Account.fromSecp256k1(deps.feePayerPrivateKey)
    : undefined

  const relay = Handler.relay({
    // Off here, the app-level middleware owns CORS for every route
    cors: false,
    path: '/rpc',
    chains: [tempoModerato],
    transports: { [tempoModerato.id]: http(deps.rpcUrl) },
    features: 'all',

    // Record before broadcast.
    //
    // A signed transaction's hash is fixed before it reaches the network, so
    // writing it down first means a crash between here and the node still
    // leaves something to reconcile against. Broadcasting first and recording
    // after is the unsafe inversion: it can land with nothing pointing at it.
    async onRequest(request) {
      if (!BROADCAST_METHODS.has(request.method)) {
        return
      }

      const raw = (request.params as readonly unknown[] | undefined)?.[0]
      if (typeof raw !== 'string' || !raw.startsWith('0x')) {
        return
      }

      // Deliberately non-fatal: failing to record must not block a user's send.
      // The indexer still sees the transaction in chain logs, and the
      // reconciler reports anything it cannot match back to a submission.
      try {
        await deps.db
          .insert(submissions)
          .values({
            txHash: keccak256(raw as Hex),
            method: request.method,
            sponsored: Boolean(feePayer),
          })
          .onConflictDoNothing()
      } catch (error) {
        log.error('relay: failed to record submission', { error: error })
      }
    },

    ...(feePayer
      ? {
          feePayer: {
            account: feePayer,
            // The sponsor holds pathUSD, never AcmeUSD: holding AcmeUSD would
            // mean minting supply no user paid for.
            feeToken: PATH_USD,
            name: 'ACME',
          },
        }
      : {}),
  })

  const app = new Hono()

  // Reject disallowed methods before the relay sees them, as a real JSON-RPC
  // error. Throwing inside `onRequest` produces a 500 with a stack trace, which
  // both reads as a server fault and leaks internals.
  app.post('/rpc', async (c, next) => {
    const body = await c.req.raw
      .clone()
      .json()
      .catch(() => null)
    if (body === null) {
      return c.json(
        { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } },
        400,
      )
    }

    const blocked = disallowedMethod(body)
    if (blocked) {
      return c.json(
        {
          jsonrpc: '2.0',
          id: Array.isArray(body) ? null : ((body as RpcBody).id ?? null),
          error: { code: -32601, message: `Method not available: ${blocked}` },
        },
        400,
      )
    }

    const raw = rawTransaction(body)
    if (raw) {
      const mismatch = await wrongSender(deps, raw).catch((error) => {
        // A guard that fails closed would block every send on a database blip.
        // The worker check is the boundary, so failing open is the safe side.
        log.error('relay: sender check failed', { error: error })
        return null
      })
      if (mismatch) {
        return c.json(
          {
            jsonrpc: '2.0',
            id: Array.isArray(body) ? null : ((body as RpcBody).id ?? null),
            error: {
              code: -32000,
              message: `This redemption must be funded from ${mismatch.expected}. Switch to that wallet and try again.`,
            },
          },
          400,
        )
      }
    }

    return next()
  })

  app.route('/', relay)
  return app
}

export { ALLOWED_METHODS, BROADCAST_METHODS, disallowedMethod }
