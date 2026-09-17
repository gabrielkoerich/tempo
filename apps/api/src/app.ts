import { type Database, offramps, onramps, submissions, users } from '@acme/db'
import { CONFIRMATIONS, chain, explorerAddress, PATH_USD } from '@acme/shared/chain'
import type { PaymentMethodsResponse } from '@acme/shared/contracts'
import { createLogger } from '@acme/shared/log'
import type { MemoKeys } from '@acme/shared/memo'
import { rails } from '@acme/shared/payments'
import { Handler } from 'accounts/server'
import { eq, sql } from 'drizzle-orm'
import { Hono } from 'hono'
import { cors } from 'hono/cors'
import type { Sql } from 'postgres'
import { type Address as Address_ } from 'viem'
import type { ChainReader } from './chain.js'
import { eventRoutes } from './events.js'
import { postgresKv } from './kv.js'
import { rateLimit } from './limits.js'
import { collect } from './metrics.js'
import {
  activityFor,
  balanceOf,
  formatActivityCursor,
  liabilities,
  parseActivityCursor,
  unattributedHolders,
  userByAddress,
} from './queries.js'
import { reconcile } from './reconcile.js'
import { createRelay } from './relay.js'
import { intentRoutes } from './routes/intents.js'
import { createViewer } from './session.js'

// Whatever the client sent, as strings. Each rail reads the keys it needs and
// refuses anything it does not recognise, so this does not have to know which
// fields belong to which method.
export type AppDeps = {
  db: Database
  // Required, or a signature from one origin could be replayed against another
  appOrigin: string
  // Tempo Wallet host, which also provides the OIDC issuer
  walletHost: string
  adminAddresses: readonly string[]
  // Shortened in development so a test that exhausts a limit does not fail
  // every test after it. Never set in production.
  rateLimitWindowMs?: number | undefined
  // Shortened in development so the idle timeout can be tested without waiting
  // half an hour. Never set in production.
  sessionIdleMs?: number | undefined
  // Populated by `bun run token:create`; absent until then
  tokenAddress?: Address_ | undefined
  memoKeys: MemoKeys
  issuerAddress?: Address_ | undefined
  rpcUrl: string
  // Absent in tests; sponsorship is then simply unavailable
  feePayerPrivateKey?: `0x${string}` | undefined
  // Derived from the key, so the float it holds can be shown without it
  feePayerAddress?: Address_ | undefined
  // Wakes the worker the moment an onramp is authorized
  notifyWorker?: (channel: string) => Promise<void>
  // A dedicated connection for LISTEN, which postgres.js manages itself.
  // Absent in tests, where the stream is simply not mounted.
  pg?: Sql | undefined
  // Read-only chain client, for figures that must come from the chain itself
  chain: ChainReader
}

const log = createLogger('api')

export function createApp(deps: AppDeps): Hono {
  const app = new Hono()
  const kv = postgresKv(deps.db)

  // The session is a cookie and the SPA is served from another origin, so every
  // request is credentialed. A wildcard origin is illegal with credentials, so
  // the exact origin has to be echoed back.
  app.use(
    '*',
    cors({
      origin: deps.appOrigin,
      credentials: true,
      allowHeaders: ['content-type'],
      allowMethods: ['GET', 'POST', 'OPTIONS'],
    }),
  )

  // The wallet owns the passkey, we only need proof the browser controls an address
  // Security headers on every response.
  //
  // None were set. The one that matters most here is framing: a payments app
  // that can be embedded is a payments app whose buttons can be clicked by
  // someone else's page, and this one has a Cash out button.
  app.use('*', async (c, next) => {
    await next()
    c.header('X-Frame-Options', 'DENY')
    c.header('X-Content-Type-Options', 'nosniff')
    c.header('Referrer-Policy', 'strict-origin-when-cross-origin')
    // The api answers JSON, so it needs no script, style or frame of its own
    c.header(
      'Content-Security-Policy',
      "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    )
    c.header('Strict-Transport-Security', 'max-age=31536000; includeSubDomains')
  })

  // Rate limits, tightest where abuse costs the most.
  //
  // Signing in is the cheapest thing to brute force and the most valuable to
  // land, so it is held tightest. Payments and redemptions are next, because
  // each one starts work that outlives the request. Reads are generous.
  //
  // The window shortens in development rather than the limits loosening. Tests
  // that prove a limit exists have to exhaust it, and a shared minute-long
  // window would then fail every later test for reasons unrelated to what it
  // asserts. Same thresholds, so the behaviour under test is the real one.
  // 60 a minute on sign-in, not 20. Sign-in has no session yet, so the limiter
  // falls back to the client address, and an office or a household behind one
  // address would share the budget. A limit that stops credential stuffing but
  // locks out a shared connection has traded a real problem for a worse one.
  const window = deps.rateLimitWindowMs ?? 60_000
  app.use('/auth/*', rateLimit({ db: deps.db, scope: 'auth', limit: 60, windowMs: window }))
  app.use('/auth', rateLimit({ db: deps.db, scope: 'auth', limit: 60, windowMs: window }))
  app.use('/onramp', rateLimit({ db: deps.db, scope: 'money', limit: 10, windowMs: window }))
  app.use('/offramp', rateLimit({ db: deps.db, scope: 'money', limit: 10, windowMs: window }))
  // The relay forwards to a node we pay for, so it is metered even though a
  // single user legitimately makes several calls per transaction
  app.use('/rpc', rateLimit({ db: deps.db, scope: 'rpc', limit: 120, windowMs: window }))
  app.use('*', rateLimit({ db: deps.db, scope: 'all', limit: 300, windowMs: window }))

  const auth = Handler.auth({
    // Off here, the app-level middleware above owns CORS for every route
    cors: false,
    store: kv,
    path: '/auth',
    origin: deps.appOrigin,
    identity: { issuer: `${deps.walletHost}/api/oidc` },
  })
  app.route('/', auth)

  // The browser's only route to the chain, so every submission passes through us
  app.route(
    '/',
    createRelay({
      db: deps.db,
      rpcUrl: deps.rpcUrl,
      feePayerPrivateKey: deps.feePayerPrivateKey,
      tokenAddress: deps.tokenAddress,
      memoKeys: deps.memoKeys,
    }),
  )

  const viewer = createViewer({
    kv,
    getSession: (request) => auth.getSession(request as never),
    adminAddresses: deps.adminAddresses,
    idleMs: deps.sessionIdleMs,
  })
  const { currentAddress, readableAddress } = viewer

  // ------------------------------------------------------------- config ----
  // Served at runtime, so a redeployed token needs no frontend rebuild
  app.get('/config', async (c) => {
    return c.json({
      chainId: chain.id,
      chainName: chain.name,
      walletHost: deps.walletHost,
      explorer: chain.blockExplorers.default.url,
      confirmations: CONFIRMATIONS,
      tokenAddress: deps.tokenAddress ?? null,
      issuerAddress: deps.issuerAddress ?? null,
      ready: Boolean(deps.tokenAddress),
    })
  })

  // --------------------------------------------------------------- user ----
  app.get('/me', async (c) => {
    const address = await currentAddress(c.req.raw)
    if (!address) {
      return c.json({ error: 'not signed in' }, 401)
    }

    const user = await userByAddress(deps.db, address)
    const isAdmin = deps.adminAddresses.includes(address.toLowerCase())
    if (!user) {
      // Created on first sight, not after a form. Signing in is the signup:
      // there is nothing else we need from the holder, and what we do need
      // comes from the provider when they first pay.
      const [fresh] = await deps.db
        .insert(users)
        .values({ address, displayName: `${address.slice(0, 6)}…${address.slice(-4)}` })
        .onConflictDoNothing()
        .returning()
      const created = fresh ?? (await userByAddress(deps.db, address))
      if (!created) {
        return c.json({ error: 'could not open an account' }, 500)
      }
      return c.json({
        address,
        isAdmin,
        explorer: explorerAddress(address),
        profile: {
          displayName: created.displayName,
          accountType: created.accountType,
          createdAt: created.createdAt,
        },
      })
    }

    return c.json({
      address,
      isAdmin,
      explorer: explorerAddress(address),
      profile: {
        displayName: user.displayName,
        accountType: user.accountType,
        createdAt: user.createdAt,
      },
    })
  })

  app.get('/balance', async (c) => {
    const allowed = await readableAddress(c.req.raw)
    if ('error' in allowed) {
      return c.json({ error: allowed.error }, allowed.status)
    }
    const address = allowed.address

    // Served from indexed events, so the browser never calls an RPC
    const balance = await balanceOf(deps.db, address)
    return c.json({ address: address.toLowerCase(), amount: balance.toString(), decimals: 6 })
  })

  app.get('/activity', async (c) => {
    const allowed = await readableAddress(c.req.raw)
    if ('error' in allowed) {
      return c.json({ error: allowed.error }, allowed.status)
    }
    const address = allowed.address

    const limit = Math.min(Number(c.req.query('limit') ?? 50) || 50, 200)
    const rows = await activityFor(
      deps.db,
      address,
      limit,
      parseActivityCursor(c.req.query('before')),
    )

    // A full page may or may not be the last. One extra request beats a count
    // query on every page
    const nextCursor = rows.length === limit ? formatActivityCursor(rows[rows.length - 1]!) : null
    return c.json({ address: address.toLowerCase(), activity: rows, nextCursor })
  })

  // -------------------------------------------------------------- admin ----
  app.get('/admin/liabilities', async (c) => {
    const auth = await viewer.requireAdmin(c.req.raw)
    if ('error' in auth) {
      return c.json({ error: auth.error }, auth.status)
    }
    if (!deps.issuerAddress) {
      return c.json({ error: 'not bootstrapped' }, 503)
    }

    const result = await liabilities(deps.db, deps.issuerAddress)
    return c.json({
      retail: result.retail.toString(),
      business: result.business.toString(),
      unverified: result.unverified.toString(),
      feeManager: result.feeManager.toString(),
      issuer: result.issuer.toString(),
      unattributed: result.unattributed.toString(),
      total: result.total.toString(),
    })
  })

  // The addresses behind the unattributed total. Empty is the normal answer,
  // and an admin needs to be able to see that it is empty rather than assume it
  app.get('/admin/unattributed', async (c) => {
    const auth = await viewer.requireAdmin(c.req.raw)
    if ('error' in auth) {
      return c.json({ error: auth.error }, auth.status)
    }
    if (!deps.issuerAddress) {
      return c.json({ error: 'not bootstrapped' }, 503)
    }

    const holders = await unattributedHolders(deps.db, deps.issuerAddress)
    return c.json({
      holders: holders.map((holder) => ({
        address: holder.address,
        balance: holder.balance,
        transfers: holder.transfers,
        firstSeen: holder.firstSeen,
        lastSeen: holder.lastSeen,
      })),
      total: holders.reduce((sum, holder) => sum + BigInt(holder.balance), 0n).toString(),
    })
  })

  // What ACME spends to run the token, as opposed to what it collects.
  //
  // Users pay their fees in AcmeUSD and that lands in the fee manager, which
  // the balance sheet shows. Every cost behind it is paid in pathUSD: gas on
  // every mint and burn, the fee a sponsored user did not pay, and the pools
  // seeded so AcmeUSD is spendable at all. None of that is denominated in the
  // token, so none of it belongs in that sheet.
  //
  // Balances, not spend. Nothing records the gas a transaction cost, so the
  // honest number is what is left rather than what has gone.
  app.get('/admin/float', async (c) => {
    const auth = await viewer.requireAdmin(c.req.raw)
    if ('error' in auth) {
      return c.json({ error: auth.error }, auth.status)
    }

    const accounts: { role: string; address: Address_; spends: string }[] = []
    if (deps.issuerAddress) {
      accounts.push({
        role: 'issuer',
        address: deps.issuerAddress,
        spends: 'gas for every mint and burn',
      })
    }
    if (deps.feePayerAddress) {
      accounts.push({
        role: 'fee payer',
        address: deps.feePayerAddress,
        spends: 'fees for users who cannot cover their own',
      })
    }

    const balances = await Promise.all(
      accounts.map(async (account) => ({
        ...account,
        balance: (
          await deps.chain.token.getBalance({
            account: account.address,
            token: PATH_USD,
          })
        ).toString(),
      })),
    )

    const [sponsored] = await deps.db
      .select({ count: sql<string>`count(*)` })
      .from(submissions)
      .where(eq(submissions.sponsored, true))

    // What putting this on chain has cost, summed from the receipts rather
    // than inferred from what is left. A mint and a burn are ACME's own
    // transactions: the user has no AcmeUSD when their first mint lands, and
    // no account either, which is the most expensive thing that happens here.
    const [mints] = await deps.db
      .select({ total: sql<string>`coalesce(sum(${onramps.networkFeePaid}), 0)` })
      .from(onramps)
    const [burns] = await deps.db
      .select({ total: sql<string>`coalesce(sum(${offramps.networkFeePaid}), 0)` })
      .from(offramps)

    const held = balances.reduce((sum, account) => sum + BigInt(account.balance), 0n)
    const spent = BigInt(mints?.total ?? 0) + BigInt(burns?.total ?? 0)

    return c.json({
      token: 'pathUSD',
      accounts: balances,
      sponsoredCount: Number(sponsored?.count ?? 0),
      // The float is an asset: it is what lets the next mint happen at all
      held: held.toString(),
      spent: spent.toString(),
      spentOnMints: (mints?.total ?? '0').toString(),
      spentOnBurns: (burns?.total ?? '0').toString(),
    })
  })

  app.route('/', intentRoutes(deps, viewer))

  // Push, so a screen does not wait out a poll interval. The poll stays as the
  // fallback for a dropped stream, which is why the intervals behind it are
  // long rather than absent.
  if (deps.pg) {
    app.route('/', eventRoutes(deps.pg, viewer))
  }

  // Test card numbers, so the form can show them rather than hiding them
  app.get('/payment-methods', (c) => {
    // Typed against the shared contract, so renaming a field here fails to
    // compile in the web client rather than at a user's browser
    const body: PaymentMethodsResponse = {
      methods: Object.values(rails).map((rail) => ({
        id: rail.id,
        label: rail.label,
        canCharge: rail.canCharge,
        canPayOut: rail.canPayOut,
        testValues: rail.testValues,
      })),
    }
    return c.json(body)
  })

  // Does the ledger agree with the chain?
  // Read live rather than cached: a stale reconciliation is worse than none,
  // because it reports agreement that may no longer hold.
  // Scraped by Fly's Prometheus over the private network, never by a browser.
  //
  // Deliberately mounted outside /api, which is the only prefix nginx forwards,
  // and nginx refuses /api/metrics explicitly on top of that. Reserve, supply
  // and customer liabilities are not figures to serve to the public.
  app.get('/metrics', async (c) => {
    if (!deps.issuerAddress || !deps.tokenAddress) {
      return c.text('# not bootstrapped\n', 503, { 'content-type': 'text/plain' })
    }
    const [metadata, head] = await Promise.all([
      deps.chain.token.getMetadata({ token: deps.tokenAddress }),
      deps.chain.getBlockNumber(),
    ])
    const body = await collect(deps.db, {
      issuerAddress: deps.issuerAddress,
      chainSupply: metadata.totalSupply,
      chainHead: head,
    })
    return c.text(body, 200, { 'content-type': 'text/plain; version=0.0.4' })
  })

  app.get('/admin/reconcile', async (c) => {
    const auth = await viewer.requireAdmin(c.req.raw)
    if ('error' in auth) {
      return c.json({ error: auth.error }, auth.status)
    }
    if (!deps.issuerAddress || !deps.tokenAddress) {
      return c.json({ error: 'not bootstrapped' }, 503)
    }

    const metadata = await deps.chain.token.getMetadata({ token: deps.tokenAddress })
    const result = await reconcile(deps.db, {
      issuerAddress: deps.issuerAddress,
      chainSupply: metadata.totalSupply,
    })
    return c.json(result)
  })

  // Anything that reaches here is a bug, and the caller is told nothing about
  // it. Hono's default renders the message, which for a driver error is the
  // failing statement: `/onramp/NaN` answered with Postgres explaining that
  // "NaN" is not a uuid. The id is validated now, and this is what covers the
  // paths nobody has found yet.
  app.onError((error, c) => {
    log.error('unhandled', {
      message: error instanceof Error ? error.message : String(error),
      stack: error instanceof Error ? (error.stack ?? null) : null,
      path: c.req.path,
      method: c.req.method,
    })
    return c.json({ error: 'Something went wrong. Nothing was charged.' }, 500)
  })

  // JSON, because every other answer from this api is JSON and a client that
  // parses the body should not have to special-case a miss
  app.notFound((c) => c.json({ error: 'not found' }, 404))

  app.get('/health', (c) => c.json({ ok: true }))

  // A bare 404 at the root is unhelpful when someone opens the API in a
  // browser to check it is alive. List what is actually here.
  app.get('/', (c) =>
    c.json({
      service: 'acme-usd api',
      endpoints: {
        'GET /health': 'liveness',
        'GET /config': 'chain and token details for the frontend',
        'POST /auth/challenge, POST /auth, POST /auth/logout': 'SIWE sign-in',
        'GET /me': 'the signed-in wallet and its profile',
        'GET /balance': 'your balance, from indexed events',
        'GET /activity': 'your movements, from indexed events',
        'POST /onramp, GET /onramp/:id, GET /onramps': 'adding money',
        'POST /offramp, GET /offramp/:id, GET /offramps': 'cashing out',
        'GET /payment-methods': 'the rails and their test values',
        'POST /rpc': 'relay to Tempo; allowlisted methods only',
        'GET /admin/*': 'liabilities, unattributed, reconcile, float (admin only)',
      },
      app: 'http://localhost:5173',
    }),
  )

  return app
}

export type App = ReturnType<typeof createApp>
