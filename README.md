# AcmeUSD

A stablecoin that ACME issues on Tempo. Users create a wallet with a passkey, buy AcmeUSD with dollars, send it to anyone, and redeem it back. Admins see what ACME owes.

Dollar movement is simulated. Everything on chain is real, on Tempo Moderato testnet (chain 42431).

- **[docs/DESIGN.md](docs/DESIGN.md)** — why it is built this way. Platform facts measured rather than assumed, the failures that shaped the ordering, and the tradeoffs with their costs stated.
- **[docs/PLAN.md](docs/PLAN.md)** — the working plan. What was decided and in what order, what is done, and what is deliberately not built.

## What it does

1. **Create a wallet.** Sign in with Tempo Wallet. A passkey protects the account, so there is no password and ACME never holds the key that moves anyone's money. The wallet is a native Tempo account, not a contract, so creating one costs nothing.
2. **Add money.** Enter a card, and AcmeUSD appears in the wallet. The card is simulated, but the tokens are real and appear on the block explorer. ACME mints only after the payment settles, so no token exists without dollars behind it.
3. **Send.** Move AcmeUSD to any address. The fee is paid in AcmeUSD, not a separate gas token, and the send screen shows it before you sign. Paying someone for the first time costs more, because Tempo charges to create an account, so the estimate is per recipient rather than a fixed number.
4. **Cash out.** Send tokens back to ACME and receive dollars. ACME destroys the tokens first and pays afterwards, so the dollars and the tokens can never both exist.
5. **Review liabilities.** Admins see who holds the outstanding supply, split into customer claims, fees collected, and tokens waiting to be burned. Customers are personal or business, which the payment provider tells us at KYC rather than something we ask anyone to declare. Anything left over is supply at addresses we have no record of, listed one by one rather than summed away. The page reconciles it against the chain and reports drift rather than hiding it.

Fees collected are not profit. Users pay gas fees in AcmeUSD; ACME pays the network in pathUSD, so what that costs sits beside the sheet in its own currency.
<!--
### Vocabulary changes

The assignment says **onramp** and **offramp**, so the code does: the tables, the routes, the state machines and the metrics all use those words, and a requirement can be traced to them by name.

The screens say **Add money** and **Cash out**, because nobody outside this industry has ever onramped anything. They are the same two flows.

| the code says | the screen says |
|---|---|
| onramp | Add money |
| offramp, redemption | Cash out |
| mint | the tokens in |
| burn | the tokens out |-->

### The rule the design serves

**No unbacked coins.** Every AcmeUSD matches dollars a user paid. Supply is created only by a settled onramp and burned only by a settled redemption. `bootstrap` mints nothing, so the token sits at zero supply until the first real payment.

## How it fits together

```text
browser ──► web       nginx serves the app and proxies /api
               │
               ▼
            api       the browser's only network peer
               │      auth, the RPC relay, reads from Postgres
               ▼
         postgres ◄── worker   watches the chain, mints, burns
```

- **web** serves the built single-page app. It also proxies `/api` to the api service, which keeps the app and the API on one origin. That matters because the session is a cookie, and a cross-site cookie would not be sent.
- **api** is the only thing the browser talks to. It handles sign-in, serves every read from Postgres, and relays chain traffic. The browser never contacts Tempo directly, so there is one place to record submissions, sponsor fees and apply policy. It holds the admin and fee-payer keys and never the issuer key.
- **worker** does everything that touches money on chain. It holds a live websocket to Tempo, indexes AcmeUSD movements, mints settled onramps, and burns redemptions. It holds the issuer key and nothing else, and takes no public traffic.
- **postgres** holds users, payment intents, the dollar reserve ledger, and indexed chain events. The indexed events are derived, so `bun run acme index:replay` can rebuild them from the chain at any time.
- **cli** is the operator context. It is the only place all three keys legitimately meet, which is why it is separate from the running services.

### How money moves

Adding money and cashing out are mirror images, and the ordering is the safety property in both.

- *Adding money* records the intent, takes the payment, and only then authorizes a mint. The API cannot mint, so the worker does it and the indexer confirms it from the chain. Money exists before tokens do.
- *Cashing out* is the reverse. ACME cannot move first, because the tokens belong to the user and only their wallet can authorize the transfer. So the user sends tokens with a hashed memo identifying the redemption, the worker matches it, burns, and only then releases dollars. Tokens are burned before dollars leave.

A redemption settles only from the wallet that quoted it. That address is pinned when the quote is made, shown in the app, and checked again by the relay before the transaction is broadcast, because a chain transfer cannot be undone and tokens sent from the wrong wallet have to be returned by hand.

A database transaction and a chain transaction cannot be committed together. Doing the irreversible step second means a crash between them is always recoverable in the safe direction.

## What you need

| | why |
|---|---|
| [Docker](https://docs.docker.com/get-started/) with Compose | runs Postgres, the api, the worker and the web server |
| [Bun](https://bun.sh) 1.3 | runs the tests and the operator CLI |

[`just`](https://just.systems) is the only optional one. It names the tasks, and `just` on its own lists them; every recipe is a thin wrapper around a command you can run directly.

Bun is not optional in practice. Ten of the fifteen `just` recipes call it, and the whole test suite is `bun test`, so `bun run check` has no containerized equivalent. Only the operator CLI does: where a command appears as `bun run acme …`, `docker compose run --rm cli …` does the same thing.

## Environment

Copy `.env.example` to `.env` and fill it in. Nothing has a dangerous default: a missing address leaves the app unbootstrapped rather than pointed somewhere wrong.

### Required

| variable | who reads it | where it comes from |
|---|---|---|
| `DATABASE_URL` | api, worker, cli | Postgres, `postgres://acme:acme@localhost:5432/acme` locally |
| `MEMO_SECRET` | api, worker, cli | `bun run acme admin:keys`. Must be identical everywhere, or no memo matches |
| `ISSUER_PRIVATE_KEY` | **worker only** | `bun run acme admin:keys` |
| `FEE_PAYER_PRIVATE_KEY` | api, cli | `bun run acme admin:keys` |
| `ADMIN_PRIVATE_KEY` | **cli only** | `bun run acme admin:keys` |
| `ACME_USD_ADDRESS` | api, worker, cli | `bun run acme token:create` |
| `ACME_USD_FROM_BLOCK` | worker, cli | `bun run acme token:create` |
| `ISSUER_ADDRESS` | api | `bun run acme token:bootstrap` |
| `ADMIN_ADDRESSES` | api | comma-separated wallets allowed on the admin page |

`ADMIN_ADDRESSES` is easy to miss. It defaults to empty, which means nobody is an admin and `/admin/*` answers 403 to everyone, including you.

### Has a working default

| variable | default | notes |
|---|---|---|
| `APP_ORIGIN` | `http://localhost:5173` | Pins the SIWE domain and decides the cookie `Secure` flag. The SDK ignores forwarded headers when it is set, so a wrong value fails sign-in with no obvious cause |
| `TEMPO_RPC_URL` | `https://rpc.moderato.tempo.xyz` | |
| `TEMPO_WALLET_HOST` | `https://wallet.tempo.xyz` | |
| `PORT` | `8787` | The api's listen port |
| `API_UPSTREAM` | `api:8787` | Where nginx forwards `/api` |
| `NGINX_RESOLVER` | `127.0.0.11` locally, `fdaa::3` on Fly | DNS nginx uses to re-resolve the api each request |
| `VITE_API_URL` | `/api` | Baked into the bundle at build time. The default is correct for both compose and Fly |
| `VITE_WALLET_HOST` | `https://wallet.tempo.xyz` | Also build time |
| `VITE_API_TARGET` | `http://localhost:8787` | Dev server proxy only |

Two more exist and **must not be set in production**. Compose and CI set both, because a test that proves a limit exists has to exhaust it, and one that proves a session times out has to outlive it.

| variable | set to | what it weakens |
|---|---|---|
| `RATE_LIMIT_WINDOW_MS` | `2000` in compose and CI | Shortens the limiter's window. Thresholds are unchanged, so the behaviour under test is the real one |
| `SESSION_IDLE_MS` | `4000` in compose and CI | Shortens the 30 minute idle timeout |

Neither has a production default: unset, the code uses 60s and 30 minutes.

Rotating `MEMO_SECRET` is not routine. It invalidates every memo already on chain, so any redemption in flight stops matching and has to be settled by hand.

## Quickstart

`just` with no arguments lists every task. The commands below are all available as `just` recipes.

```bash
cp .env.example .env
just up
just migrate
```

Generate the three keys and put them in `.env`:

```bash
docker compose run --rm cli admin:keys
```

Fund them, create the token, and configure it. Each command prints env for you to set in `.env` before the next one:

```bash
docker compose run --rm cli admin:airdrop
docker compose run --rm cli token:create   # prints ACME_USD_ADDRESS, ACME_USD_FROM_BLOCK
docker compose run --rm cli token:bootstrap      # prints ISSUER_ADDRESS
```

Start everything:

```bash
docker compose up -d
```

The app is at http://localhost:5173 and the API at http://localhost:8787.

Nothing in `docker compose up` mutates state. Migrations, key generation, token creation and role grants are all deliberate commands, never side effects of starting the stack.

## Why three keys

Least privilege, enforced at the container boundary.

| key | roles | held by |
|---|---|---|
| admin | `defaultAdmin`, `pause`, `unpause` | cli only, never deployed |
| issuer | `issuer` | worker only |
| feePayer | none | cli, api |

The admin key is the one that never reaches a server. No running service reads it, so there is no long-lived process able to pause the token or grant a role. That holds only because pausing is a CLI action: putting it on the admin page would mean the key sitting warm in a public service, traded for saving an operator a terminal.

`MEMO_SECRET` is generated alongside them. It is not a chain key and moves no money. It keys the memo that ties an onchain movement to the ledger row that authorized it, so every service needs the same value and rotating it orphans any redemption already in flight.

The API never receives the issuer key, so no bug in the public service can mint. The worker never receives the admin key, so it cannot grant itself roles or pause the token. If the issuer key leaks, the admin key revokes it. `bootstrap` asserts this and fails if the issuer ever holds `DEFAULT_ADMIN_ROLE`.

## The CLI

```bash
bun run acme db:migrate       # apply pending database migrations
bun run acme index:replay     # re-index AcmeUSD movements from the chain

bun run acme token:create     # create the AcmeUSD stablecoin
bun run acme token:bootstrap  # grant roles and seed fee pools for an existing token

bun run acme admin:keys       # generate the keys and secrets the system uses
bun run acme admin:airdrop    # request testnet stablecoins for our keys, or any address
bun run acme admin:reconcile  # check that the ledger agrees with the chain
```

This is the one part of the project with a containerized equivalent, for anyone without Bun. The command after the prefix is identical:

```bash
docker compose run --rm cli admin:reconcile
```

Every command takes `--help`.

### Useful options

```bash
bun run acme admin:airdrop --balances      # show balances, request nothing
bun run acme admin:airdrop 0xabc… 0xdef…   # fund specific addresses
bun run acme token:create --dry-run        # show what would happen, send nothing
bun run acme token:create --salt 0x…       # reproducible token address
bun run acme token:bootstrap --sample 200  # sample more blocks for validator preferences
bun run acme index:replay --check          # compare indexed supply against the chain
bun run acme index:replay --reset          # drop derived state, rebuild from the chain
```

`bun run acme admin:reconcile` exits non-zero on a critical finding, so it works as a health check in cron or CI.

## Testing

```bash
bun run check      # lint, types and tests
bun run test       # tests only
bun run fix        # apply lint and format fixes
```

Tests run against `acme_test`, a separate database. They refuse to start against the live one. The integration tests insert intents in states the worker claims, so pointing them at the live database would have a running worker mint for real.

Create the test database once:

```bash
docker compose exec postgres createdb -U acme acme_test
bun run acme db:migrate   # with TEST_DATABASE_URL set
```

## Local HTTPS

Optional. Every flow works over plain HTTP, so skip this unless you want local behaviour to match production.

Nothing in the quickstart uses it. `APP_ORIGIN` defaults to `http://localhost:5173` and Caddy sits behind the `tls` profile, so `docker compose up` never starts it.

The wallet opens in a popup either way, because we ask for one: `Dialog.popup()` in `wagmi.config.ts`. Left to itself the SDK mounts an iframe on a secure origin, and `wallet.tempo.xyz` answers that frame with `X-Frame-Options: DENY`, so sign-in was a dead button on the deployed site while working locally over HTTP. The passkey ceremony runs on `wallet.tempo.xyz`, which is HTTPS regardless of what serves this app.

What HTTPS actually changes here is the session cookie's `Secure` flag, and matching production's origin handling.

To develop against a secure origin:

```bash
docker compose --profile tls up -d caddy
docker compose cp caddy:/data/caddy/pki/authorities/local/root.crt /tmp/caddy-root.crt
sudo security add-trusted-cert -d -r trustRoot \
  -k /Library/Keychains/System.keychain /tmp/caddy-root.crt
```

Set `APP_ORIGIN=https://localhost:8443`, restart the api, and open https://localhost:8443.

Caddy generates its own CA and keeps it in the `caddy-data` volume. Removing that volume generates a new one, and the copy you trusted stops matching. The symptom is a certificate warning after everything worked before. Repeat the two commands above to trust the new root.

None of this applies in production. Fly terminates TLS with a real certificate, so there is nothing to generate or trust.

## Development without Docker

Postgres still runs in a container. Everything else can run on the host:

```bash
docker compose up -d postgres
bun install
bun run dev:api
bun run dev:worker
bun run dev:web
```

The Vite dev server proxies `/api` to the API, so dev and production are both same origin and the session cookie behaves identically in each.

## Test cards and accounts

The payment rail is simulated and accepts only these values. Anything else is refused, so it cannot be mistaken for something that takes real details.

Adding money:

| card | behaviour |
|---|---|
| `4242 4242 4242 4242` | approves |
| `4000 0000 0000 0002` | declines |
| `4000 0000 0000 9995` | insufficient funds |

Cashing out, with any routing number:

| account | behaviour |
|---|---|
| `000123456789` | pays out |
| `000111111116` | declines |
| `000222222227` | insufficient funds |

Both screens show these under the field, so nobody has to find this page.

## Layout

```text
apps/
  api/        Hono. Auth, the RPC relay, and reads served from Postgres
  worker/     Indexer, minter, burner. Holds the only key that can mint
  cli/        Operator commands
  web/        Vite and React. nginx serves it and proxies /api
    pages/        One file per screen: SignIn, Wallet, AddMoney, Send, CashOut, Admin
    components/   Shared rendering: money, forms, account menu, error boundary
    lib/          Everything that is not a component: api client, session, fees, wagmi
    copy.ts       Long-form product copy, kept out of the markup
packages/
  shared/     Money, memos, chain config, intent state machines
  db/         Drizzle schema and migrations
deploy/       Fly configuration
docs/         DESIGN.md, the reasoning; PLAN.md, the working plan
```

## Sessions

Signing in sets an `HttpOnly; Secure; SameSite=Lax` cookie. Two clocks bound it: the SDK's absolute 24 hours, and a 30 minute idle timeout of ours. An idle session is deleted rather than merely refused, so it cannot be revived by a later request inside the absolute window.

The idle marker is written at most once every two minutes, which keeps the timeout accurate to within that interval without a database write on every request.

A session on its own cannot move money. No access key is requested at connect time, so every transfer needs a fresh passkey from the wallet. What a stolen cookie exposes is a balance and a history, which is why the timeout is worth having and why it is not the only thing standing between an attacker and the funds.

## Monitoring

Services log one JSON object per line to stdout. Fly captures that with no agent and stores it in VictoriaLogs, so `level:error service:worker` is a query rather than a grep. The CLI still prints sentences, because an operator reading a terminal is not a log consumer.

Fly has no alerting of its own, so anything worth waking someone for is a metric, not a log line. The api exposes `/metrics` in Prometheus format and `deploy/fly.toml` tells Fly's managed Prometheus to scrape it over the private network. It is not publicly reachable: it sits outside `/api`, the only prefix nginx forwards, and nginx refuses `/api/metrics` on top of that.

**No alert is currently firing.** The rules in [`deploy/grafana/alerting.yaml`](deploy/grafana/alerting.yaml) are written down, not deployed. Fly's Grafana is the open-source build against a query-only Prometheus, so it cannot be provisioned from a file: rules created there live in its database and nowhere else, and someone has to import this one through its alert rules page. A self-hosted Grafana mounts the same file at `/etc/grafana/provisioning/alerting` and applies it on start.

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

## If something looks wrong

```bash
bun run acme admin:reconcile        # does the ledger agree with the chain
bun run acme index:replay --check   # is the indexer behind
bun run acme index:replay           # re-index from the chain, safe to repeat
docker compose logs -f worker
```

Indexed state is derived. The chain is the source of truth, and `bun run acme index:replay` rebuilds from it at any time.

## Deploying

Three Fly apps, and the split is not arbitrary.

`deploy/fly.toml` runs `web` and `api` as process groups of one app, so they share a hostname. That is what lets the `SameSite=Lax` session cookie work: `fly.dev` is on the Public Suffix List, so two `fly.dev` apps are different sites and the browser would not send the cookie.

`deploy/fly.worker.toml` runs the worker alone. Fly scopes secrets to an app rather than a process group, so keeping the worker in the first app would hand the api the issuer key. Both services warn at boot if that happens. The worker serves no traffic, so it loses nothing by being separate.

`deploy/fly.postgres.toml` runs Postgres as an app we operate, with a volume and no public port.

The workflow builds the image once with Buildx and deploys that same digest to both app configs, so web, api and worker are provably the same code. The Dockerfile's last stage carries bun and nginx together for exactly that reason; `docker compose` targets the smaller `server` and `web` stages instead.

All three apps run in `iad` (Ashburn). To move, change `primary_region` in each config and recreate the machines: `flyctl deploy` creates new machines in the primary region but never relocates existing ones. The database volume is pinned to its region, so moving that one means a dump, a new volume, and a restore.

Two things deploy, and they deploy differently.

**The database is set up once, by hand:** `just deploy-db`. It holds the only state that cannot be rebuilt from the chain, so no code release touches it. A bad deploy can take the services down, never the ledger.

**Everything else ships from CI.** Push to `master` and the workflow runs the gate, syncs secrets, builds one image, releases web, api and worker from it, migrates, and reconciles. `just deploy` triggers the same workflow without a push; `just deploy-watch` follows it.

It refuses to release if a secret is missing. An absent secret does not stop the app booting, it stops it working, which is far harder to read from logs.

Store these as repository secrets:

| secret | goes to | where it comes from |
|---|---|---|
| `FLY_API_TOKEN` | the workflow | `flyctl tokens create org` |
| `DATABASE_URL` | both apps | the Postgres app, at `acme-usd-db.internal:5432` |
| `MEMO_SECRET` | both apps | `bun run acme admin:keys` |
| `ACME_USD_ADDRESS` | both apps | `bun run acme token:create` |
| `ACME_USD_FROM_BLOCK` | both apps | `bun run acme token:create` |
| `ISSUER_PRIVATE_KEY` | **worker only** | `bun run acme admin:keys` |
| `FEE_PAYER_PRIVATE_KEY` | **web and api only** | `bun run acme admin:keys` |
| `ADMIN_ADDRESSES` | web and api | wallets allowed on the admin page |
| `ISSUER_ADDRESS` | web and api | `bun run acme token:bootstrap` |

`ADMIN_PRIVATE_KEY` is deliberately not in that list. Nothing running reads it.

Set `FLY_ORG` as a repository *variable* if your org is not `personal`. The token needs org scope rather than app scope, because it pushes one image and deploys it to two apps.

GitHub is the source of truth and Fly holds a replica. The workflow writes them with `flyctl secrets import --stage`, which stores them without cutting a release, so the deploy that follows applies them in one restart instead of two.

Nothing is exposed along the way, and each part of that is deliberate:

- Values reach the step through `env`, never interpolated into the script. GitHub echoes a step body as written, so the log shows `DATABASE_URL=$DATABASE_URL`.
- `import` reads `NAME=VALUE` from stdin. `secrets set` would take them as arguments, where the shell expands each value before exec and the real key lands in `flyctl`'s argv.
- The presence check reports missing secrets by name only.
- GitHub masks any registered secret that does reach a log, which is the backstop rather than the mechanism.

This does mean GitHub holds the issuer key, the one key that can mint, so treat repository admin as treasury access. The `production` environment on the deploy job is what contains it: its reviewer list decides who can cut a release. [docs/DESIGN.md](docs/DESIGN.md) has the reasoning.

`APP_ORIGIN` is not a secret and lives in `deploy/fly.toml`. It is the value most worth getting right: it pins the SIWE domain and decides the cookie `Secure` flag, and the SDK ignores forwarded headers when it is set. Point it at a hostname you do not serve and sign-in fails with no obvious cause.

Rotating `MEMO_SECRET` is not a routine action. It invalidates every memo already on chain, so any redemption in flight stops matching and has to be settled by hand.

## License

MIT. See [LICENSE](LICENSE).
