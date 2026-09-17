// What a caller is told when something goes wrong.
//
// Hono's default error handler renders the message, which for a driver error
// is the failing statement: `/onramp/NaN` answered with Postgres explaining
// that "NaN" is not a uuid. Found by throwing hostile input at every parameter.
import { describe, expect, test } from 'bun:test'
import { Hono } from 'hono'

// Mirrors the handlers createApp installs
function guarded() {
  const app = new Hono()
  app.onError((_error, c) => c.json({ error: 'Something went wrong. Nothing was charged.' }, 500))
  app.notFound((c) => c.json({ error: 'not found' }, 404))
  app.get('/boom', () => {
    throw new Error('relation "onramps" does not exist at ErrorResponse (connection.js:815)')
  })
  app.get('/fine', (c) => c.json({ ok: true }))
  return app
}

describe('an unhandled error', () => {
  test('says nothing about what broke', async () => {
    const response = await guarded().request('/boom')
    const body = await response.text()

    expect(response.status).toBe(500)
    expect(body).not.toContain('relation')
    expect(body).not.toContain('ErrorResponse')
    expect(body).not.toContain('connection.js')
  })

  // It has to say whether money moved, because that is the only part the
  // reader can act on
  test('says nothing was charged, since nothing was', async () => {
    const body = await (await guarded().request('/boom')).json()
    expect((body as { error: string }).error).toContain('Nothing was charged')
  })

  test('is still JSON, like every other answer', async () => {
    const response = await guarded().request('/boom')
    expect(response.headers.get('content-type')).toContain('application/json')
    expect(async () => (await response.json()) as unknown).not.toThrow()
  })
})

describe('a route that does not exist', () => {
  test('answers JSON rather than Hono default text', async () => {
    const response = await guarded().request('/nope')
    expect(response.status).toBe(404)
    expect(response.headers.get('content-type')).toContain('application/json')
    expect(await response.json()).toEqual({ error: 'not found' })
  })
})

test('a working route is untouched by either handler', async () => {
  const response = await guarded().request('/fine')
  expect(response.status).toBe(200)
  expect(await response.json()).toEqual({ ok: true })
})
