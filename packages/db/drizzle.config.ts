import { defineConfig } from 'drizzle-kit'

export default defineConfig({
  dialect: 'postgresql',
  schema: './packages/db/src/schema.ts',
  out: './packages/db/migrations',
  dbCredentials: {
    url: process.env.DATABASE_URL || 'postgres://acme:acme@localhost:5432/acme',
  },
})
