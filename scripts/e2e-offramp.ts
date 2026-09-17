// End-to-end redemption against the live chain.
//
// Onramps a fresh wallet, then redeems from it: the user signs the transfer
// themselves (paying the fee in AcmeUSD), the worker detects it by memo, burns,
// and only then releases dollars.

import { createDatabase, offramps, reserveEntries, users } from '@acme/db'
import { PATH_USD } from '@acme/shared/chain'
import { readDeployment, requireIssuer, requireToken } from '@acme/shared/deployment'
import { encodeMemo, memoKeys, requireMemoSecret } from '@acme/shared/memo'
import { eq, sql } from 'drizzle-orm'
import { Secp256k1 } from 'ox'
import { formatUnits, parseUnits } from 'viem'
import { Account, createClient } from 'viem/tempo'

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

const { db, sql: pg } = createDatabase(process.env.DATABASE_URL as string, { max: 2 })
const deployment = readDeployment()
const token = requireToken(deployment)
const issuer = requireIssuer(deployment)

const read = createClient({ testnet: true, feeToken: PATH_USD })
const { createOnramp } = await import('../apps/api/src/onramp.js')
const { createOfframp } = await import('../apps/api/src/offramp.js')

const wallet = Account.fromSecp256k1(Secp256k1.randomPrivateKey())
const [user] = await db
  .insert(users)
  .values({
    address: wallet.address.toLowerCase(),
    displayName: 'Offramp Test',
    accountType: 'retail',
  })
  .returning()
if (!user) {
  throw new Error('could not create user')
}
console.log(`user   ${wallet.address}`)
console.log(`issuer ${issuer}\n`)

const reserveNow = async () => {
  const [r] = await db
    .select({ cents: sql<string>`coalesce(sum(${reserveEntries.deltaCents}), 0)` })
    .from(reserveEntries)
  return Number(r?.cents ?? 0)
}
const supplyNow = async () => (await read.token.getMetadata({ token })).totalSupply

console.log('1. onramp $40 so there is something to redeem')
const onrampId = crypto.randomUUID()
const onramp = await createOnramp(db, {
  id: onrampId,
  userId: user.id,
  method: 'card' as const,
  amountCents: 40_00,
  instrument: { number: '4242424242424242', expiry: '12/30', cvc: '123' },
})
if (!onramp.ok) {
  throw new Error(onramp.error)
}
await pg.notify('onramp', '')
const waitFor = async (check: () => Promise<boolean>, ms: number, label: string) => {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (await check()) {
      return true
    }
    await new Promise((r) => setTimeout(r, 1500))
  }
  console.log(`   timed out waiting for ${label}`)
  return false
}
await waitFor(
  async () =>
    (await read.token.getBalance({ account: wallet.address, token })).amount === 40_000_000n,
  90_000,
  'mint',
)
console.log(
  `   balance ${(await read.token.getBalance({ account: wallet.address, token })).formatted}`,
)

const supplyBefore = await supplyNow()
const reserveBefore = await reserveNow()
console.log(
  `   supply ${formatUnits(supplyBefore, 6)}  reserve $${(reserveBefore / 100).toFixed(2)}`,
)

console.log('\n2. quote a $15 redemption')
const offrampId = crypto.randomUUID()
const quote = await createOfframp(db, {
  id: offrampId,
  userId: user.id,
  senderAddress: user.address,
  bank: { routingNumber: '110000000', accountNumber: '000123456789' },
  amount: parseUnits('15', 6).toString(),
})
if (!quote.ok) {
  throw new Error(quote.error)
}
console.log(`   status ${quote.offramp.status}, send to ${issuer}`)

console.log('\n3. user sends the tokens, paying the fee in AcmeUSD')
const userClient = createClient({ account: wallet, testnet: true, feeToken: token })
const sent = await userClient.token.transferSync({
  token,
  to: issuer,
  amount: parseUnits('15', 6),
  memo: encodeMemo(offrampId, memoKeys(requireMemoSecret())),
})
const feeTokenIsAcme = sent.receipt.feeToken?.toLowerCase() === token.toLowerCase()
console.log(`   tx ${sent.receipt.transactionHash}`)
console.log(`   feeToken is AcmeUSD: ${feeTokenIsAcme}`)

console.log('\n4. worker detects, burns, then pays out')
await waitFor(
  async () => {
    const [row] = await db.select().from(offramps).where(eq(offramps.id, offrampId))
    return row?.status === 'payout_sent'
  },
  120_000,
  'payout',
)
const [final] = await db.select().from(offramps).where(eq(offramps.id, offrampId))
console.log(`   status  ${final?.status}`)
console.log(`   deposit ${final?.depositTxHash}`)
console.log(`   burn    ${final?.burnTxHash}`)

console.log('\n5. books agree')
const supplyAfter = await supplyNow()
const reserveAfter = await reserveNow()
console.log(
  `   supply  ${formatUnits(supplyBefore, 6)} -> ${formatUnits(supplyAfter, 6)}  (burned ${formatUnits(supplyBefore - supplyAfter, 6)})`,
)
console.log(
  `   reserve $${(reserveBefore / 100).toFixed(2)} -> $${(reserveAfter / 100).toFixed(2)}  (paid out $${((reserveBefore - reserveAfter) / 100).toFixed(2)})`,
)
console.log(`   burned 15 AcmeUSD: ${supplyBefore - supplyAfter === 15_000_000n}`)
console.log(`   debited $15.00:    ${reserveBefore - reserveAfter === 1500}`)
console.log(
  `   user balance ${(await read.token.getBalance({ account: wallet.address, token })).formatted}`,
)

await pg.end()
process.exit(0)
