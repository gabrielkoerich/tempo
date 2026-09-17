import { createDatabase } from '@acme/db'
import type { Command } from 'commander'
import { migrate as runMigrations } from 'drizzle-orm/postgres-js/migrator'
import { requireEnv } from '../context.js'

export const migrate = (program: Command): Command =>
  program
    .command('db:migrate')
    .description('Apply pending database migrations')
    .action(async () => {
      // Deliberate, not automatic. A migration is a schema mutation, and one
      // running unattended on every `docker compose up` is a bad default for
      // anything holding a ledger.
      const { db, sql } = createDatabase(requireEnv('DATABASE_URL'), { max: 1 })
      const folder = new URL('../../../../packages/db/migrations', import.meta.url).pathname
      await runMigrations(db, { migrationsFolder: folder })
      console.log('migrations applied')
      await sql.end()
    })
