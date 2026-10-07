# Task runner for AcmeUSD. `just` with no argument lists everything.
#
# Deploying is split in two on purpose. The database is an app we operate and it
# holds the only state that cannot be rebuilt, so it is never touched by a code
# release: a bad deploy can take the services down but not the ledger. Everything
# else ships from CI on a push to master.


default:
    @just --list --unsorted

# ---------------------------------------------------------------- local ----

# Start Postgres, then the api, worker and web
up:
    docker compose up -d

# Stop everything, keeping the database volume
down:
    docker compose down

# Follow the worker, which is where money actually moves
logs service="worker":
    docker compose logs -f {{service}}

# Lint, types and tests. The same gate CI runs
check:
    bun run check

# Apply lint and format fixes
fix:
    bun run fix

# Tests only, without lint or types
test:
    bun run test

# Apply pending migrations to the local database
migrate:
    bun run acme db:migrate

# Create the throwaway test database, once
test-db:
    docker compose exec postgres createdb -U acme acme_test || true
    DATABASE_URL=postgres://acme:acme@localhost:5432/acme_test bun run acme db:migrate

# ------------------------------------------------------------- operator ----

# Generate the keys and secrets, to paste into .env
keys:
    bun run acme admin:keys

# Fund our keys with testnet tokens
airdrop *args:
    bun run acme admin:airdrop {{args}}

# Create the AcmeUSD token, then grant roles and seed fee pools
token-create *args:
    bun run acme token:create {{args}}

# Grant roles and seed fee pools on an existing token
bootstrap *args:
    bun run acme token:bootstrap {{args}}

# Re-index from the chain. Safe to repeat, and it repairs bad rows
replay *args:
    bun run acme index:replay {{args}}

# Does the ledger agree with the chain? Non-zero exit on a critical finding
reconcile:
    bun run acme admin:reconcile

# --------------------------------------------------------------- deploy ----

# Release the database app. Setup only; no code deploy ever touches it
deploy-db:
    flyctl deploy --config deploy/fly.postgres.toml --app acme-usd-db

# Release web, api and worker without pushing. CI does this on push to master
deploy:
    gh workflow run CI --repo gabrielkoerich/tempo
    @echo "started; follow it with: just deploy-watch"

# Follow the running deploy to completion
deploy-watch:
    gh run watch $(gh run list --workflow CI --limit 1 --json databaseId -q '.[0].databaseId') --exit-status

# What the deployed system thinks of itself
status:
    @flyctl status --app acme-usd
    @flyctl status --app acme-usd-worker
    @flyctl status --app acme-usd-db

# Tail logs from a deployed app
prod-logs app="acme-usd-worker":
    flyctl logs --app {{app}}

# Reserve, supply, reconciler findings and indexer lag, read from the api
metrics:
    flyctl ssh console --app acme-usd --process-group api -C "wget -qO- http://localhost:8787/metrics"

# ------------------------------------------------------------------ vps ----
# The same system on our own VPS with Kamal, config/deploy.yml. Secrets come from passbox

# First time only: installs Docker on the box, starts Postgres, deploys every role
vps-setup:
    # the DB password is made on the box once and never leaves it, deploys read it back over ssh
    ssh root@100.81.98.106 'f=/root/.config/acme-usd/postgres_password; [ -s $f ] || (umask 077; mkdir -p ${f%/*}; openssl rand -hex 24 > $f)'
    kamal setup

# Build, migrate, and release web, api and worker in one go
vps-deploy:
    kamal deploy

# Where it runs and what is live
vps-status:
    kamal details

# Tail one role's logs: web, api or worker
vps-logs role="worker":
    kamal app logs --roles={{role}} -f

# Reserve, supply, reconciler findings and indexer lag, read from the api
vps-metrics:
    kamal app exec --roles=api --reuse "wget -qO- http://localhost:8787/metrics"

# Operator CLI against the VPS database, e.g. just vps-acme admin:reconcile
vps-acme *args:
    kamal app exec --roles=api --reuse "bun run apps/cli/src/index.ts {{args}}"
