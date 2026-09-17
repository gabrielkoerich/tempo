// End-to-end onramp against the live chain.
//
// Exercises the paths that matter for correctness: a settled payment mints
// exactly once, a declined payment mints nothing, and a retried request is
// idempotent rather than charging twice.

import { createDatabase, onramps, reserveEntries, users } from '@acme/db'
import { PATH_USD } from '@acme/shared/chain'
import { readDeployment, requireToken } from '@acme/shared/deployment'
import { and, eq } from 'drizzle-orm'
import { Secp256k1 } from 'ox'
import { formatUnits } from 'viem'
import { Account, createClient } from 'viem/tempo'

const databaseUrl = process.env.DATABASE_URL
if (!databaseUrl) {
  throw new Error('missing DATABASE_URL')
}

// These scripts drive the *live* deployment: they authorize real payments, mint
// real supply with the issuer key, and leave rows in the ledger you deliver.
// That is the point, they prove the system end to end, but it makes them an
// operator action, not something to run by reflex.
//
// Requiring an explicit opt-in keeps them out of any automated path, which is
// how a test fixture once reached a live worker.
if (process.env.E2E_CONFIRM !== 'yes') {
  console.error('This drives the LIVE deployment and mints real AcmeUSD.')
  console.error('It will leave users, intents and supply in the ledger.')
  console.error('')
  console.error('Re-run with E2E_CONFIRM=yes if that is what you want.')
  process.exit(1)
}

const { db, sql: pg } = createDatabase(databaseUrl, { max: 2 })
const deployment = readDeployment()
const token = requireToken(deployment)
const client = createClient({ testnet: true, feeToken: PATH_USD })

// A wallet standing in for a signed-up user. The HTTP layer needs a passkey
// session, so this drives the intent logic directly against the same database
// the API and worker use.
const wallet = Account.fromSecp256k1(Secp256k1.randomPrivateKey())
const [user] = await db
  .insert(users)
  .values({
    address: wallet.address.toLowerCase(),
    displayName: 'E2E Test User',
    accountType: 'retail',
  })
  .returning()
if (!user) {
  throw new Error('could not create test user')
}
console.log(`test user ${wallet.address}`)

const { createOnramp } = await import('../apps/api/src/onramp.js')

const supplyBefore = (await client.token.getMetadata({ token })).totalSupply
console.log(`supply before ${formatUnits(supplyBefore, 6)}\n`)

// ---------------------------------------------------------- declined card ---
console.log('1. declined card must mint nothing')
const declinedId = crypto.randomUUID()
const declined = await createOnramp(db, {
  id: declinedId,
  userId: user.id,
  method: 'card' as const,
  amountCents: 5_000,
  instrument: { number: '4000000000000002', expiry: '12/30', cvc: '123' },
})
console.log(`   result: ${declined.ok ? 'ok' : declined.error}`)
const [declinedRow] = await db.select().from(onramps).where(eq(onramps.id, declinedId))
console.log(`   status: ${declinedRow?.status}`)
const declinedReserve = await db
  .select()
  .from(reserveEntries)
  .where(eq(reserveEntries.onrampId, declinedId))
console.log(`   reserve entries: ${declinedReserve.length} (must be 0)`)

// ---------------------------------------------------------- approved card ---
console.log('\n2. approved card mints once')
const goodId = crypto.randomUUID()
const approved = await createOnramp(db, {
  id: goodId,
  userId: user.id,
  method: 'card' as const,
  amountCents: 25_00,
  instrument: { number: '4242424242424242', expiry: '12/30', cvc: '123' },
})
if (!approved.ok) {
  throw new Error(`expected approval, got ${approved.error}`)
}
console.log(`   status after authorize: ${approved.onramp.status}`)

// ------------------------------------------------------------ idempotency ---
console.log('\n3. the same request twice must not charge or mint twice')
const replay = await createOnramp(db, {
  id: goodId,
  userId: user.id,
  method: 'card' as const,
  amountCents: 25_00,
  instrument: { number: '4242424242424242', expiry: '12/30', cvc: '123' },
})
console.log(`   replayed: ${replay.ok && replay.replayed}`)
const reserveRows = await db
  .select()
  .from(reserveEntries)
  .where(eq(reserveEntries.onrampId, goodId))
console.log(`   reserve entries for this onramp: ${reserveRows.length} (must be 1)`)

// -------------------------------------------------------------- the mint ----
console.log('\n4. waiting for the worker to mint…')
await pg.notify('onramp', '')
let final = approved.onramp
const deadline = Date.now() + 90_000
while (Date.now() < deadline) {
  const [row] = await db.select().from(onramps).where(eq(onramps.id, goodId))
  if (row) {
    final = row
    if (row.status === 'minted' || row.status === 'mint_failed') {
      break
    }
  }
  await new Promise((r) => setTimeout(r, 1500))
}
console.log(`   status: ${final.status}`)
console.log(`   tx:     ${final.txHash ?? '(none)'}`)
if (final.lastError) {
  console.log(`   error:  ${final.lastError}`)
}

// ---------------------------------------------------------- verification ----
console.log('\n5. chain agrees')
const supplyAfter = (await client.token.getMetadata({ token })).totalSupply
const balance = await client.token.getBalance({ account: wallet.address, token })
console.log(`   supply ${formatUnits(supplyBefore, 6)} -> ${formatUnits(supplyAfter, 6)}`)
console.log(`   user balance ${balance.formatted}`)
// $25.00 = 2500 cents = 25_000_000 base units at 6dp
const expected = 25_000_000n
console.log(`   minted exactly the authorized amount: ${supplyAfter - supplyBefore === expected}`)

const mintedCount = await db
  .select()
  .from(onramps)
  .where(and(eq(onramps.userId, user.id), eq(onramps.status, 'minted')))
console.log(`   minted onramps for this user: ${mintedCount.length} (must be 1)`)

await pg.end()
process.exit(0)
