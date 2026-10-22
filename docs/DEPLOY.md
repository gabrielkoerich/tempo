# Deploying and operating AcmeUSD

How the deployed system is released and watched. [README](../README.md) covers running it locally, [DESIGN.md](DESIGN.md) covers why it is built this way.

## Deploying

Kamal on the US VPS, configured in `config/deploy.yml`. One image runs as three roles: `web` (nginx, holds no secret), `api`, and `worker` (the only role with the issuer key). Postgres is the `db` accessory, `postgres:18-alpine` with no published port, reached as `acme-usd-db` on the Kamal network. The app answers at `https://acme-usd.162-35-16-194.sslip.io`: sslip.io resolves any name carrying an IP to that IP, so a new app needs no DNS work, and setting `APPS_DOMAIN` switches to an owned domain with one wildcard record.

**The database is set up once, by hand:** `just vps-setup`. It makes the Postgres password on the box, where it stays, and boots the accessory. It holds the only state that cannot be rebuilt from the chain, so `kamal deploy` never touches it. A bad deploy can take the services down, never the ledger.

**Everything else ships from CI.** Merging to `master` deploys, so `check` and `docker` are required to merge and a red build cannot reach production. On merge the workflow runs the gate and then `kamal deploy`, the same command `just vps-deploy` runs from the Mac: build one image, push it to GHCR, boot the three roles on it. The api runs `db:migrate` before it serves, since a pre-deploy hook has no env file on a first deploy. A reconcile runs last, as an alarm rather than a gate. `just deploy` triggers the workflow without a push, `just deploy-watch` follows it.

`.kamal/secrets` holds no value. Each line reads an env var first and falls back to passbox, so CI and the Mac run the same file. Kamal writes the values to root-only env files on the box, one per role. The workflow refuses to release if any of these is missing:

| name | kind | goes to | where it comes from |
|---|---|---|---|
| `VPS_HOST` | variable | the workflow | the VPS public IP, `162.35.16.194` |
| `VPS_KNOWN_HOSTS` | variable | the workflow | the box's ed25519 host key, pinned so another box on that IP is refused |
| `VPS_SSH_KEY` | secret | the workflow | a deploy key in root's `authorized_keys` on the box |
| `KAMAL_REGISTRY_PASSWORD` | secret | the workflow | a classic token with `write:packages`, `github/ghcr-write-token` in passbox |
| `MEMO_SECRET` | secret | api and worker | `bun run acme admin:keys` |
| `ACME_USD_ADDRESS` | secret | api and worker | `bun run acme token:create` |
| `ACME_USD_FROM_BLOCK` | secret | worker | `bun run acme token:create` |
| `ISSUER_PRIVATE_KEY` | secret | **worker only** | `bun run acme admin:keys` |
| `ADMIN_ADDRESSES` | secret | api | wallets allowed on the admin page |
| `ISSUER_ADDRESS` | secret | api | `bun run acme token:bootstrap` |

On the Mac the same values live in passbox as `tempo/vps` fields. `ADMIN_PRIVATE_KEY` and `FEE_PAYER_PRIVATE_KEY` are deployed nowhere. Nothing running reads them.

GitHub holds the issuer key, the one key that can mint, so treat repository admin as treasury access. The deploy job runs in a GitHub environment, which is where a reviewer list would gate releases. None is configured, so any merge to `master` cuts one.

`APP_ORIGIN` is not a secret and lives in `config/deploy.yml`. It pins the SIWE domain and decides the cookie `Secure` flag, and the SDK ignores forwarded headers when it is set. Point it at a hostname you do not serve and sign-in fails with no obvious cause.

Rotating `MEMO_SECRET` is not a routine action. It invalidates every memo already on chain, so any redemption in flight stops matching and has to be settled by hand.

Costs: backups, upgrades and the box itself are ours, and the VPS is on trial until 2026-11-01, so the deployment must stay movable. It is: point `VPS_HOST` at another server and run `just vps-setup`. Fly ran it until 2026-10-07; [DESIGN.md](DESIGN.md) still records why it was built for Fly.

## Monitoring

Services log one JSON object per line to stdout. Docker keeps it on the box, capped at 10 MB per container, and `just vps-logs worker` tails it. Nothing ships logs off the box yet. The CLI still prints sentences, because an operator reading a terminal is not a log consumer.

Anything worth waking someone for is a metric, not a log line. The api exposes `/metrics` in Prometheus format and `just vps-metrics` reads it. Nothing scrapes it on the VPS yet. It is not publicly reachable: it sits outside `/api`, the only prefix nginx forwards, and nginx refuses `/api/metrics` on top of that.

**No alert is currently firing.** The rules in [`deploy/grafana/alerting.yaml`](../deploy/grafana/alerting.yaml) are written down, not deployed. No Prometheus or Grafana runs on the VPS. A self-hosted Grafana mounts the same file at `/etc/grafana/provisioning/alerting` and applies it on start.

They are kept as a file anyway, so what production should watch for is reviewable and diffable rather than living in one person's browser. Container liveness is watched separately: Home Assistant reads every container on the box through Portainer and notifies the owner when one is down for two minutes.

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

**Back up the database.** Nothing backs up the VPS database yet. Losing it means losing the payments behind tokens the chain still holds, so supply stays real and its backing becomes unprovable. One machine, no replica. Fix: a nightly `pg_dump` to object storage with a tested restore, then a managed provider for PITR and failover. Any provider will do, the app takes only a `DATABASE_URL`.

**Deploy the alert rules.** They are written and not running, so nothing pages. See [Monitoring](#monitoring).

**Fee pool depletion.** Nothing watches the pools. If the AcmeUSD side empties, transfers stop being priceable and fail, which looks like an outage with no error to explain it.

**A second worker.** Needs an advisory lock around the indexer sweep first, for the reason in [DESIGN.md](DESIGN.md#scaling-the-worker-needs-an-advisory-lock-first).
