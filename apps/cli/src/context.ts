import { createDatabase, type DatabaseHandle } from '@acme/db'
import { PATH_USD } from '@acme/shared/chain'
import { readDeployment } from '@acme/shared/deployment'
import { memoKeys, requireMemoSecret } from '@acme/shared/memo'
import type { Hex } from 'viem'
import { formatUnits } from 'viem'
import { Account, createClient, http } from 'viem/tempo'

export type Role = 'admin' | 'issuer' | 'feePayer'

const KEY_ENV: Record<Role, string> = {
  admin: 'ADMIN_PRIVATE_KEY',
  issuer: 'ISSUER_PRIVATE_KEY',
  feePayer: 'FEE_PAYER_PRIVATE_KEY',
}

export function requireEnv(name: string): string {
  const value = process.env[name]
  if (!value) {
    throw new Error(`missing ${name}`)
  }
  return value
}

export function createContext() {
  const databaseUrl = requireEnv('DATABASE_URL')
  const rpcUrl = process.env.TEMPO_RPC_URL ?? 'https://rpc.moderato.tempo.xyz'

  let handle: DatabaseHandle | undefined
  const open = (): DatabaseHandle => {
    handle ??= createDatabase(databaseUrl, { max: 2 })
    return handle
  }

  // Not cached. ReturnType<typeof Account.fromSecp256k1> is a widened
  // instantiation that no longer satisfies the client's account requirement,
  // so the call has to stay inline for inference to keep the specific type.
  const account = (role: Role) => {
    const key = process.env[KEY_ENV[role]]
    if (!key) {
      throw new Error(`missing ${KEY_ENV[role]}, run: acme keys`)
    }
    return Account.fromSecp256k1(key as Hex)
  }

  const deployment = readDeployment()

  return {
    memoKeys: memoKeys(requireMemoSecret()),
    rpcUrl,
    databaseUrl,
    deployment,
    get db() {
      return open().db
    },
    async close() {
      await handle?.sql.end()
    },
    account,
    reader: () => readClient(rpcUrl),
    // Inlined rather than routed through a helper, which widens the type and
    // loses the client's default account
    signer: (role: Role) =>
      createClient({
        account: account(role),
        testnet: true,
        feeToken: PATH_USD,
        transport: http(rpcUrl),
      }),
  }
}

function readClient(rpcUrl: string) {
  return createClient({ testnet: true, feeToken: PATH_USD, transport: http(rpcUrl) })
}

export type Context = ReturnType<typeof createContext>

export const usd = (amount: bigint): string => formatUnits(amount, 6)

export const step = (message: string): void => console.log(`\n▸ ${message}`)

// Commands are operator tools, so a failure should read as one line, not a stack
export async function withContext(run: (context: Context) => Promise<void>): Promise<void> {
  const context = createContext()
  try {
    await run(context)
  } catch (error) {
    console.error(`\nerror: ${(error as Error).message}`)
    process.exitCode = 1
  } finally {
    await context.close()
  }
}
