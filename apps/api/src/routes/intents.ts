import type { Instrument } from '@acme/shared/payments'
import { Hono } from 'hono'
import type { AppDeps } from '../app.js'
import {
  canFund,
  createOfframp,
  getOfframp,
  listOfframps,
  offrampInstructions,
} from '../offramp.js'
import { createOnramp, getOnramp, listOnramps } from '../onramp.js'
import { userByAddress } from '../queries.js'
import type { Viewer } from '../session.js'
import { serializeOfframp, serializeOnramp } from './serialize.js'

// Only what the client is allowed to see. An allow list rather than the row,
// so a column added later does not ship itself to the browser
export type Profile = { id: string; address: string }

// Everything here needs the same two answers, and repeating them six times is
// how one of them eventually gets forgotten
async function requireProfile(
  deps: AppDeps,
  viewer: Viewer,
  request: Request,
  missing = 'no profile',
): Promise<Profile | { error: string; status: 401 | 403 }> {
  const address = await viewer.currentAddress(request)
  if (!address) {
    return { error: 'not signed in', status: 401 }
  }
  const user = await userByAddress(deps.db, address)
  if (!user) {
    return { error: missing, status: 403 }
  }
  return { id: user.id, address: user.address }
}

// Postgres compares a uuid column against a uuid, and rejects anything else
// with an error rather than an empty result. An id from a path is whatever the
// caller typed, so `/onramp/NaN` reached the driver and came back a 500.
// Checked here, a bad id is simply not found.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

// Anything a caller sends that is not a string or a number is dropped. The rail
// validates its own instrument, this only has to get it there
function readInstrument(raw: unknown): Instrument {
  if (!raw || typeof raw !== 'object') {
    return {}
  }
  const out: Instrument = {}
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value === 'string' || typeof value === 'number') {
      out[key] = String(value)
    }
  }
  return out
}

export function intentRoutes(deps: AppDeps, viewer: Viewer): Hono {
  const routes = new Hono()
  const profile = (request: Request, missing?: string) =>
    requireProfile(deps, viewer, request, missing)

  routes.post('/onramp', async (c) => {
    const user = await profile(c.req.raw, 'finish signing up first')
    if ('error' in user) {
      return c.json({ error: user.error }, user.status)
    }

    const body = await c.req.json().catch(() => null)
    if (!body || typeof body !== 'object') {
      return c.json({ error: 'expected a JSON body' }, 400)
    }

    // Card by default, so a client that sends no method still works
    const method = body.method === 'ach' ? 'ach' : 'card'
    const result = await createOnramp(deps.db, {
      id: String(body.id ?? ''),
      userId: user.id,
      amountCents: Number(body.amountCents),
      method,
      instrument: readInstrument(body.instrument),
    })

    if (!result.ok) {
      return c.json({ error: result.error }, result.status as 400)
    }

    // Best effort: the worker polls too, so a failed notify costs latency and
    // never the intent
    if (!result.replayed) {
      await deps.notifyWorker?.('onramp').catch(() => {})
    }

    return c.json({ onramp: serializeOnramp(result.onramp) }, result.replayed ? 200 : 201)
  })

  routes.get('/onramp/:id', async (c) => {
    const user = await profile(c.req.raw)
    if ('error' in user) {
      return c.json({ error: user.error }, user.status)
    }
    const id = c.req.param('id')
    if (!UUID.test(id)) {
      return c.json({ error: 'not found' }, 404)
    }

    const row = await getOnramp(deps.db, id, user.id)
    if (!row) {
      return c.json({ error: 'not found' }, 404)
    }
    return c.json({ onramp: serializeOnramp(row) })
  })

  routes.get('/onramps', async (c) => {
    const user = await profile(c.req.raw)
    if ('error' in user) {
      return c.json({ error: user.error }, user.status)
    }
    const rows = await listOnramps(deps.db, user.id)
    return c.json({ onramps: rows.map(serializeOnramp) })
  })

  // ACME cannot move first: the user holds the tokens and only their passkey
  // can authorize the transfer, so this returns where to send them and the memo
  // that identifies the redemption
  routes.post('/offramp', async (c) => {
    const user = await profile(c.req.raw, 'finish signing up first')
    if ('error' in user) {
      return c.json({ error: user.error }, user.status)
    }
    if (!deps.issuerAddress) {
      return c.json({ error: 'not bootstrapped' }, 503)
    }

    const body = await c.req.json().catch(() => null)
    const result = await createOfframp(deps.db, {
      id: String(body?.id ?? ''),
      userId: user.id,
      senderAddress: user.address,
      amount: String(body?.amount ?? ''),
      bank: readInstrument(body?.bank),
    })

    if (!result.ok) {
      return c.json({ error: result.error }, result.status as 400)
    }

    return c.json(
      {
        offramp: serializeOfframp(result.offramp),
        instructions: offrampInstructions(result.offramp, deps.issuerAddress, deps.memoKeys),
      },
      result.replayed ? 200 : 201,
    )
  })

  routes.get('/offramp/:id', async (c) => {
    const user = await profile(c.req.raw)
    if ('error' in user) {
      return c.json({ error: user.error }, user.status)
    }
    const id = c.req.param('id')
    if (!UUID.test(id)) {
      return c.json({ error: 'not found' }, 404)
    }

    const row = await getOfframp(deps.db, id, user.id)
    if (!row) {
      return c.json({ error: 'not found' }, 404)
    }
    return c.json({
      offramp: serializeOfframp(row),
      instructions: deps.issuerAddress
        ? offrampInstructions(row, deps.issuerAddress, deps.memoKeys)
        : null,
    })
  })

  // Asking to fund a redemption, which can be refused.
  //
  // A wallet broadcasts its own transfers, so the relay never sees one and
  // cannot stop it. This is the only server-side gate there is: the browser has
  // to ask here before it can send, and once a deposit has arrived the answer
  // is no. Without it a second click funds the same redemption twice and those
  // tokens strand at the issuer with no intent left to settle them.
  routes.post('/offramp/:id/fund', async (c) => {
    const user = await profile(c.req.raw)
    if ('error' in user) {
      return c.json({ error: user.error }, user.status)
    }
    const id = c.req.param('id')
    if (!UUID.test(id)) {
      return c.json({ error: 'not found' }, 404)
    }

    const row = await getOfframp(deps.db, id, user.id)
    if (!row) {
      return c.json({ error: 'not found' }, 404)
    }
    const refusal = canFund(row)
    if (refusal) {
      return c.json({ error: refusal.error }, refusal.status)
    }
    if (!deps.issuerAddress) {
      return c.json({ error: 'not ready' }, 503)
    }

    return c.json({
      offramp: serializeOfframp(row),
      instructions: offrampInstructions(row, deps.issuerAddress, deps.memoKeys),
    })
  })

  routes.get('/offramps', async (c) => {
    const user = await profile(c.req.raw)
    if ('error' in user) {
      return c.json({ error: user.error }, user.status)
    }
    const rows = await listOfframps(deps.db, user.id)
    return c.json({ offramps: rows.map(serializeOfframp) })
  })

  return routes
}
