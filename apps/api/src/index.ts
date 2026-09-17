/***
 * API entry point.
 *
 * Config is read here and injected, so keys have no import path into the browser bundle.
 * This process holds the admin and fee-payer keys, never the issuer key
 */
import { createDatabase } from '@acme/db'
import { PATH_USD } from '@acme/shared/chain'
import { readDeployment } from '@acme/shared/deployment'
import { createLogger } from '@acme/shared/log'
import { memoKeys, requireMemoSecret } from '@acme/shared/memo'
import { privateKeyToAccount } from 'viem/accounts'
import { createClient, http } from 'viem/tempo'
import { createApp } from './app.js'
import { narrowChain } from './chain.js'

const log = createLogger('api')

const databaseUrl = process.env.DATABASE_URL
if (!databaseUrl) {
  throw new Error('missing DATABASE_URL')
}

const port = Number(process.env.PORT ?? 8787)
// Tempo Wallet owns the passkey; we only verify signatures against it
const walletHost = process.env.TEMPO_WALLET_HOST ?? 'https://wallet.tempo.xyz'
// SIWE pins the challenge to this origin. If it does not match where the app is
// actually served, sign-in fails, so it is explicit rather than inferred.
const appOrigin = process.env.APP_ORIGIN ?? 'http://localhost:5173'
const rpcUrl = process.env.TEMPO_RPC_URL ?? 'https://rpc.moderato.tempo.xyz'
const adminAddresses = (process.env.ADMIN_ADDRESSES ?? '')
  .split(',')
  .map((entry) => entry.trim().toLowerCase())
  .filter(Boolean)

// Neither server should hold this. It is an operator key, used from the CLI,
// which is what lets the deployment run with no process able to pause or to
// grant a role.
if (process.env.ADMIN_PRIVATE_KEY) {
  log.warn('ADMIN_PRIVATE_KEY is set on a server; it belongs only to the operator')
}

if (process.env.ISSUER_PRIVATE_KEY) {
  log.warn('warning: ISSUER_PRIVATE_KEY is set on the api; it should only reach the worker')
}

const { db, sql: pg } = createDatabase(databaseUrl)

// Produced by `acme token:create` and `acme bootstrap`, supplied as env
const deployment = readDeployment()

// Read-only: no account, so this client cannot sign anything even by accident
const chain = createClient({ testnet: true, feeToken: PATH_USD, transport: http(rpcUrl) })

const app = createApp({
  db,
  chain: narrowChain(chain),
  walletHost,
  appOrigin,
  adminAddresses,
  rateLimitWindowMs: process.env.RATE_LIMIT_WINDOW_MS
    ? Number(process.env.RATE_LIMIT_WINDOW_MS)
    : undefined,
  sessionIdleMs: process.env.SESSION_IDLE_MS ? Number(process.env.SESSION_IDLE_MS) : undefined,
  rpcUrl,
  feePayerPrivateKey: process.env.FEE_PAYER_PRIVATE_KEY as `0x${string}` | undefined,
  // The address only, so the admin page can show what float is left without the
  // key going anywhere near it
  feePayerAddress: process.env.FEE_PAYER_PRIVATE_KEY
    ? (privateKeyToAccount(
        process.env.FEE_PAYER_PRIVATE_KEY as `0x${string}`,
      ).address.toLowerCase() as `0x${string}`)
    : undefined,
  // Postgres NOTIFY wakes the worker immediately; it also polls as a fallback
  notifyWorker: async (channel) => {
    await pg.notify(channel, '')
  },
  pg,
  tokenAddress: deployment.tokenAddress,
  issuerAddress: deployment.issuerAddress,
  memoKeys: memoKeys(requireMemoSecret()),
})

log.info(`api listening on :${port}`)
log.info(`  wallet ${walletHost}`)
log.info(`  origin ${appOrigin}`)
log.info(`  token  ${deployment.tokenAddress ?? '(run: acme token:create)'}`)
log.info(`  admins ${adminAddresses.length}`)
log.info(`  relay  /rpc -> ${rpcUrl}`)
log.info(
  `  sponsor ${process.env.FEE_PAYER_PRIVATE_KEY ? 'enabled' : 'disabled (no FEE_PAYER_PRIVATE_KEY)'}`,
)

export default { port, fetch: app.fetch }
