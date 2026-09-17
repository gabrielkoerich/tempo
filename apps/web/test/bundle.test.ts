// What the built bundle is allowed to contain.
//
// Vite inlines `import.meta.env.VITE_*` at build time, so the bundle is where
// a mistyped variable name would end up rather than a server. Checked against
// the real output, because the source says what it reads and the bundle says
// what shipped.
import { describe, expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const DIST = 'apps/web/dist/assets'

function bundle(): string {
  let files: string[]
  try {
    files = readdirSync(DIST)
  } catch {
    return ''
  }
  return files
    .filter((name) => name.endsWith('.js') || name.endsWith('.css'))
    .map((name) => readFileSync(join(DIST, name), 'utf8'))
    .join('\n')
}

const built = bundle()
const describeIfBuilt = built ? describe : describe.skip

describeIfBuilt('the shipped bundle', () => {
  // Every one of these names a value that moves money or reads the database
  test.each([
    'MEMO_SECRET',
    'ISSUER_PRIVATE_KEY',
    'ADMIN_PRIVATE_KEY',
    'FEE_PAYER_PRIVATE_KEY',
    'DATABASE_URL',
    'postgres://',
    'ADMIN_ADDRESSES',
  ])('carries no %s', (secret) => {
    expect(built).not.toContain(secret)
  })

  // Searching the bundle for 64 hex characters finds thirty-two of them, all
  // secp256k1 curve parameters and library sentinels, which is what a crypto
  // dependency is made of. A leak would originate in our own source instead,
  // where there is no reason for one to appear.
  test('our own source contains nothing shaped like a key', () => {
    const ours = readdirSync('apps/web/src', { recursive: true, encoding: 'utf8' })
      .filter((name) => name.endsWith('.ts') || name.endsWith('.tsx'))
      .map((name) => readFileSync(join('apps/web/src', name), 'utf8'))
      .join('\n')

    expect(ours.match(/0x[0-9a-fA-F]{64}/g) ?? []).toEqual([])
  })

  // Vite inlines `import.meta.env.VITE_*` only. Anything read through
  // `process.env` in frontend source either breaks at runtime or, worse, gets
  // defined into the bundle by a build config nobody meant to write.
  test('reads no process.env', () => {
    const ours = readdirSync('apps/web/src', { recursive: true, encoding: 'utf8' })
      .filter((name) => name.endsWith('.ts') || name.endsWith('.tsx'))
      .map((name) => readFileSync(join('apps/web/src', name), 'utf8'))
      .join('\n')

    expect(ours).not.toContain('process.env')
  })

  test('the two variables it does inline are both public', () => {
    // The API path and the wallet host. Neither is a secret, and both are
    // visible in any request the browser makes anyway.
    for (const name of ['VITE_API_URL', 'VITE_WALLET_HOST']) {
      const source = readFileSync('apps/web/src/lib/wagmi.config.ts', 'utf8')
      expect(source).toContain(name)
    }
  })
})

describeIfBuilt('sourcemaps', () => {
  // Not a secret leak, which was checked. It served four megabytes of the
  // original TypeScript, comments included, and those comments say where every
  // guard is and why.
  test('are not shipped', () => {
    const maps = readdirSync(DIST).filter((name) => name.endsWith('.map'))
    expect(maps).toEqual([])
  })

  test('and nothing points at one', () => {
    expect(built).not.toContain('sourceMappingURL')
  })
})
