# Deploying and operating AcmeUSD

How the deployed system is released and watched. [README](../README.md) covers running it locally, [DESIGN.md](DESIGN.md) covers why it is built this way.

## Deploying

Three Fly apps.

`deploy/fly.toml` runs `web` and `api` as process groups of one app, so they share a hostname. That is what lets the `SameSite=Lax` session cookie work: `fly.dev` is on the Public Suffix List, so two `fly.dev` apps are different sites and the browser would not send the cookie.

`deploy/fly.worker.toml` runs the worker alone. Fly scopes secrets to an app rather than a process group, so keeping the worker in the first app would hand the api the issuer key. Both services warn at boot if that happens. The worker serves no traffic, so it loses nothing by being separate.

`deploy/fly.postgres.toml` runs Postgres as an app we operate, with a volume and no public port.

The workflow builds the image once with Buildx and deploys that same digest to both app configs, so web, api and worker are provably the same code. The Dockerfile's last stage carries bun and nginx together for exactly that reason; `docker compose` targets the smaller `server` and `web` stages instead.

All three run in `iad`. Moving means changing `primary_region` and recreating the machines, since `flyctl deploy` never relocates an existing one. The database volume is pinned, so that one needs a dump and restore.

Two things deploy, and they deploy differently.

**The database is set up once, by hand:** `just deploy-db`. It holds the only state that cannot be rebuilt from the chain, so no code release touches it. A bad deploy can take the services down, never the ledger.

**Everything else ships from CI.** Merging to `master` deploys, so `check` and `docker` are required to merge and a red build cannot reach production. Approvals are not, since one maintainer approving their own work proves nothing.

On merge the workflow runs the gate, syncs secrets, builds one image, releases web, api and worker from it, migrates, and reconciles. `just deploy` triggers the same workflow without a push; `just deploy-watch` follows it.

It refuses to release if a secret is missing. An absent secret does not stop the app booting, only working, which is harder to diagnose.

Store these as repository secrets:

| secret | goes to | where it comes from |
|---|---|---|
| `FLY_API_TOKEN` | the workflow | `flyctl tokens create org` |
| `DATABASE_URL` | both apps | the Postgres app, at `acme-usd-db.internal:5432` |
| `MEMO_SECRET` | both apps | `bun run acme admin:keys` |
| `ACME_USD_ADDRESS` | both apps | `bun run acme token:create` |
| `ACME_USD_FROM_BLOCK` | both apps | `bun run acme token:create` |
| `ISSUER_PRIVATE_KEY` | **worker only** | `bun run acme admin:keys` |
| `ADMIN_ADDRESSES` | web and api | wallets allowed on the admin page |
| `ISSUER_ADDRESS` | web and api | `bun run acme token:bootstrap` |

`ADMIN_PRIVATE_KEY` is deliberately not in that list. Nothing running reads it.

Set `FLY_ORG` as a repository *variable* if your org is not `personal`. The token needs org scope rather than app scope, because it pushes one image and deploys it to two apps.

GitHub is the source of truth and Fly holds a replica. The workflow writes them with `flyctl secrets import --stage`, which stores them without cutting a release, so the deploy that follows applies them in one restart instead of two.

Values reach the step through `env` and `import` reads them from stdin, so no key is ever interpolated into a script or passed as an argv. [docs/DESIGN.md](DESIGN.md) has the reasoning.

This does mean GitHub holds the issuer key, the one key that can mint, so treat repository admin as treasury access. The deploy job runs in a GitHub environment, which is where a reviewer list would gate releases. None is configured, so any merge to `master` cuts one. [docs/DESIGN.md](DESIGN.md) has the reasoning.

`APP_ORIGIN` is not a secret and lives in `deploy/fly.toml`. It is the value most worth getting right: it pins the SIWE domain and decides the cookie `Secure` flag, and the SDK ignores forwarded headers when it is set. Point it at a hostname you do not serve and sign-in fails with no obvious cause.

Rotating `MEMO_SECRET` is not a routine action. It invalidates every memo already on chain, so any redemption in flight stops matching and has to be settled by hand.

## Monitoring

Services log one JSON object per line to stdout. Fly captures that with no agent and stores it in VictoriaLogs, so `level:error service:worker` is a query rather than a grep. The CLI still prints sentences, because an operator reading a terminal is not a log consumer.

Fly has no alerting of its own, so anything worth waking someone for is a metric, not a log line. The api exposes `/metrics` in Prometheus format and `deploy/fly.toml` tells Fly's managed Prometheus to scrape it over the private network. It is not publicly reachable: it sits outside `/api`, the only prefix nginx forwards, and nginx refuses `/api/metrics` on top of that.

**No alert is currently firing.** The rules in [`deploy/grafana/alerting.yaml`](../deploy/grafana/alerting.yaml) are written down, not deployed. Fly's Grafana is the open-source build against a query-only Prometheus, so it cannot be provisioned from a file: rules created there live in its database and nowhere else, and someone has to import this one through its alert rules page. A self-hosted Grafana mounts the same file at `/etc/grafana/provisioning/alerting` and applies it on start.

They are kept as a file anyway, so what production should watch for is reviewable and diffable rather than living in one person's browser.

| condition | means |
|---|---|
| `acme_reconcile_findings{kind="under_reserved"} > 0` | supply is not fully backed. Stop issuing |
| `acme_reconcile_findings{severity="critical"} > 0` | the ledger and the chain disagree |
| `acme_offramps_awaiting_payout > 0` for 10m | tokens burned, dollars not sent. The user has neither |
| `acme_onramps_exhausted > 0` | a payment was taken and never minted |
| `acme_indexer_lag_blocks > 500` | balances are stale, so every figure is suspect |
| `absent(acme_supply_tokens)` | nothing is being scraped, so nothing above can alert |

The last one matters more than it looks. Every other rule fires on a value, and none of them fires when there is no value at all.

The reconciler itself is not a manual step: `/metrics` runs it on every scrape, so the findings above are recomputed continuously. It also runs on every deploy, and `bun run acme admin:reconcile` runs it on demand.

## Improvements

Known gaps, in the order I would fix them.

**Back up the database.** Fly snapshots the volume daily, 5 days retention. A day of RPO means losing the payments behind tokens the chain still holds, so supply stays real and its backing becomes unprovable. One machine, no replica, restore never tested. Fix: `pg_dump` to object storage, then a managed provider for PITR and failover. Any provider will do, the app takes only a `DATABASE_URL`, and off Fly it costs TLS and latency.

**Deploy the alert rules.** They are written and not running, so nothing pages. See [Monitoring](#monitoring).

**Fee pool depletion.** Nothing watches the pools. If the AcmeUSD side empties, transfers stop being priceable and fail, which looks like an outage with no error to explain it.

**A second worker.** Needs an advisory lock around the indexer sweep first, for the reason in [DESIGN.md](DESIGN.md#scaling-the-worker-needs-an-advisory-lock-first).

## Self-hosted on the US VPS with Kamal

The same three services also deploy to our own VPS with [Kamal](https://kamal-deploy.org), configured in `config/deploy.yml`. `just vps-setup` once, then `just vps-deploy` builds one image, migrates, and releases web, api and worker together. The app answers at `https://acme-usd.162-35-16-194.sslip.io`: the host is derived from the service name, and sslip.io resolves any name carrying an IP to that IP, so a new app needs no DNS work. Setting `APPS_DOMAIN` switches to an owned domain with one wildcard record.

| Fly | Kamal |
|---|---|
| three apps, so secrets stay apart | three roles, each with only its own env. web holds no secret at all, which Fly could not do |
| `acme-usd-db` machine with a volume | `db` accessory, `postgres:18-alpine`, no published port, reached as `acme-usd-db` |
| `release_command` migrates first | the api role runs `db:migrate` before it starts serving, since a pre-deploy hook has no env file on the first deploy |
| `api.process.acme-usd.internal` | the api role's network alias `acme-usd-api` on the Kamal network |
| `flyctl secrets set` | `.kamal/secrets`, read from passbox on the Mac at deploy time and written by Kamal to root-only env files on the box. The DB password is made on the box by `just vps-setup` and never leaves it |

Costs: backups, upgrades and the box itself are ours, the image goes through GHCR, and the VPS is on trial until 2026-11-01, so the deployment must stay movable. It is: point the hosts at another server and run `just vps-setup`.
