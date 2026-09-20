import { type Database, offramps } from '@acme/db'
import { createLogger } from '@acme/shared/log'
import { decodeMemo, type MemoKeys } from '@acme/shared/memo'
import { Handler } from 'accounts/server'
import { eq } from 'drizzle-orm'
import { Hono } from 'hono'
import { type Address, decodeFunctionData, type Hex, http } from 'viem'
import { Transaction } from 'viem/tempo'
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

// What a signed-out page may ask for.
//
// The landing page quotes the mint fee before anyone has an account, so a gas
// price has to be reachable without a session. Both are cheap to serve and
// worth nothing to steal, which is what makes the hole safe to leave open.
const PUBLIC_METHODS = new Set(['eth_chainId', 'eth_gasPrice'])

// Does this request ask for more than a signed-out page needs?
export function needsSession(body: unknown): boolean {
  const entries: RpcBody[] = Array.isArray(body) ? body : [body as RpcBody]
  return entries.some((entry) => !PUBLIC_METHODS.has(String(entry?.method)))
}

// Is the caller claiming to be someone other than our own page?
//
// Spoofable by anything that is not a browser, so this is not the control: it
// turns away drive-by reuse and the session gate is what actually holds. A
// request with neither header is not a browser at all.
//
// A list, because the app answers on more than one origin: locally over both
// plain http and TLS, and in production on its own domain.
export function foreignOrigin(
  headers: { origin?: string | undefined; referer?: string | undefined },
  allowed: readonly string[],
): boolean {
  const claimed = headers.origin ?? originOf(headers.referer)
  return claimed === undefined || !allowed.includes(claimed)
}

function originOf(url: string | undefined): string | undefined {
  if (!url) {
    return undefined
  }
  try {
    return new URL(url).origin
  } catch {
    return undefined
  }
}

export type RelayDeps = {
  db: Database
  rpcUrl: string
  tokenAddress?: Address | undefined
  memoKeys: MemoKeys
  allowedOrigins: readonly string[]
  currentAddress: (request: Request) => Promise<string | null>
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

// The id a JSON-RPC error has to echo. A batch has no single one
function idOf(body: unknown): unknown {
  return Array.isArray(body) ? null : ((body as RpcBody).id ?? null)
}

function rpcError(body: unknown, code: number, message: string) {
  return { jsonrpc: '2.0', id: idOf(body), error: { code, message } } as const
}

// The message to refuse a redemption funded from the wrong wallet, or null.
//
// Fails open: a guard that failed closed would block every send on a database
// blip, and the worker check is the actual boundary.
async function senderRefusal(deps: RelayDeps, body: unknown): Promise<string | null> {
  const raw = rawTransaction(body)
  if (!raw) {
    return null
  }
  const mismatch = await wrongSender(deps, raw).catch((error) => {
    log.error('relay: sender check failed', { error: error })
    return null
  })
  return mismatch
    ? `This redemption must be funded from ${mismatch.expected}. Switch to that wallet and try again.`
    : null
}

export function createRelay(deps: RelayDeps): Hono {
  const relay = Handler.relay({
    // Off here, the app-level middleware owns CORS for every route
    cors: false,
    path: '/rpc',
    chains: [tempoModerato],
    transports: { [tempoModerato.id]: http(deps.rpcUrl) },
    features: 'all',
  })

  const app = new Hono()

  // Reject disallowed methods before the relay sees them, as a real JSON-RPC
  // error. Throwing inside `onRequest` produces a 500 with a stack trace, which
  // both reads as a server fault and leaks internals.
  app.post('/rpc', async (c, next) => {
    if (
      foreignOrigin(
        { origin: c.req.header('origin'), referer: c.req.header('referer') },
        deps.allowedOrigins,
      )
    ) {
      return c.json({ error: 'Not available from this origin.' }, 403)
    }

    const body = await c.req.raw
      .clone()
      .json()
      .catch(() => null)
    if (body === null) {
      return c.json(rpcError(null, -32700, 'Parse error'), 400)
    }

    if (needsSession(body) && !(await deps.currentAddress(c.req.raw))) {
      return c.json({ error: 'Sign in to use this.' }, 401)
    }

    const blocked = disallowedMethod(body)
    if (blocked) {
      return c.json(rpcError(body, -32601, `Method not available: ${blocked}`), 400)
    }

    const misdirected = await senderRefusal(deps, body)
    if (misdirected) {
      return c.json(rpcError(body, -32000, misdirected), 400)
    }

    return next()
  })

  app.route('/', relay)
  return app
}

export { ALLOWED_METHODS, BROADCAST_METHODS, disallowedMethod, PUBLIC_METHODS }
