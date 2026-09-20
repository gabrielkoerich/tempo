import { CHANGES, type Change, parseChange } from '@acme/db'
import { Hono } from 'hono'
import type { Sql } from 'postgres'
import type { Viewer } from './session.js'

// Under nginx's proxy_read_timeout, so an idle stream is not cut for being
// quiet. A comment line is a no-op to EventSource.
const HEARTBEAT_MS = 25_000

// Server-sent events: a GET that never finishes.
//
// One way, so there is no upgrade to negotiate and the session cookie
// authenticates it like any other request. EventSource reconnects on its own,
// which is the part that would otherwise be ours to write.
//
// The client is told what to refetch, never the value. It then asks for it
// through the same authorised routes as always, so this stream can leak
// nothing that a request would not already return.
export function eventRoutes(pg: Sql, viewer: Viewer): Hono {
  const app = new Hono()

  // One subscriber per process, fanned out to the streams it holds. Postgres
  // reaches every machine; this reaches every tab on this one.
  const listeners = new Map<string, Set<(change: Change) => void>>()
  let listening = false

  function subscribe(address: string, onChange: (change: Change) => void): () => void {
    // Once per process. Nothing awaits the listen, so a boolean is the guard
    if (!listening) {
      listening = true
      pg.listen(CHANGES, (payload) => {
        const change = parseChange(payload)
        if (!change) {
          return
        }
        for (const send of listeners.get(change.address) ?? []) {
          send(change)
        }
      })
    }

    const forAddress = listeners.get(address) ?? new Set()
    forAddress.add(onChange)
    listeners.set(address, forAddress)

    return () => {
      forAddress.delete(onChange)
      if (forAddress.size === 0) {
        listeners.delete(address)
      }
    }
  }

  app.get('/events', async (c) => {
    // The session decides which address this stream carries. A client naming
    // its own would be the `?address=` hole in a longer-lived form.
    const address = await viewer.currentAddress(c.req.raw)
    if (!address) {
      return c.json({ error: 'not signed in' }, 401)
    }

    const encoder = new TextEncoder()
    let unsubscribe = () => {}
    let beat: ReturnType<typeof setInterval> | undefined

    const body = new ReadableStream({
      start(controller) {
        const write = (line: string) => {
          try {
            controller.enqueue(encoder.encode(line))
          } catch {
            // The client went away between the check and the write
          }
        }

        // Tells EventSource the stream is open, and flushes any proxy that is
        // waiting for a first byte
        write(': open\n\n')

        unsubscribe = subscribe(address, (change) => {
          write(`data: ${JSON.stringify({ kinds: change.kinds })}\n\n`)
        })

        beat = setInterval(() => write(': beat\n\n'), HEARTBEAT_MS)
      },
      cancel() {
        unsubscribe()
        if (beat) {
          clearInterval(beat)
        }
      },
    })

    return new Response(body, {
      headers: {
        'content-type': 'text/event-stream',
        'cache-control': 'no-store',
        connection: 'keep-alive',
        // Belt and braces with nginx's own config, and the header nginx itself
        // honours if it is ever fronted by another proxy
        'x-accel-buffering': 'no',
      },
    })
  })

  return app
}
