# AcmeUSD

[![CI](https://github.com/gabrielkoerich/tempo/actions/workflows/ci.yml/badge.svg)](https://github.com/gabrielkoerich/tempo/actions/workflows/ci.yml)

A stablecoin that ACME issues on Tempo. Users create a wallet with a passkey, buy AcmeUSD with dollars, send it to anyone, and redeem it back. Admins see what ACME owes.

Dollar movement is simulated. Everything on chain is real, on Tempo Moderato testnet (chain 42431).

- **[docs/DESIGN.md](docs/DESIGN.md)** — why it is built this way. Platform facts, failures that shaped the ordering, and the tradeoffs with costs stated.
- **[docs/PLAN.md](docs/PLAN.md)** — the working plan. What was decided and in what order, what is done, and what is decided not to built.

## What it does

1. **Create a wallet.** Sign in with Tempo Wallet. A passkey protects the account, so there is no password and ACME never holds the key that moves anyone's money. The wallet is a native Tempo account, not a contract, so creating one costs nothing.
2. **Add money.** Enter a card, and AcmeUSD appears in the wallet. The card is simulated, but the tokens are real and appear on the block explorer. ACME mints only after the payment settles, so no token exists without dollars behind it.
3. **Send.** Move AcmeUSD to any address. The fee is paid in AcmeUSD, not a separate gas token, and the send screen shows it before you sign. Paying someone for the first time costs more, because Tempo charges to create an account, so the estimate is per recipient rather than a fixed number.
4. **Cash out.** Send tokens back to ACME and receive dollars. ACME destroys the tokens first and pays afterwards, so the dollars and the tokens can never both exist.
5. **Review liabilities.** Admins see who holds the outstanding supply, split into customer claims, fees collected, and tokens waiting to be burned. Customers are personal or business, which the payment provider tells us at KYC rather than something we ask anyone to declare. Anything left over is supply at addresses we have no record of, listed one by one rather than summed away. The page reconciles it against the chain and reports drift rather than hiding it.

Fees collected are not profit. Users pay gas fees in AcmeUSD; ACME pays the network in pathUSD, so what that costs sits beside the sheet in its own currency.


### The rule the design serves

**No unbacked coins.** Every AcmeUSD matches dollars a user paid. Supply is created only by a settled onramp and burned only by a settled redemption. `bootstrap` mints nothing, so the token sits at zero supply until the first real payment.

## How it fits together

```text
browser ──► web       nginx serves the app and proxies /api
   ▲           │
   │           ▼
   └─ SSE ── api       the browser's only network peer
               │ ▲     auth, the RPC relay, reads from Postgres
               ▼ │ NOTIFY
         postgres ◄── worker   watches the chain, mints, burns
```

- **web** serves the built single-page app and proxies `/api` to the api service, so both share an origin.
- **api** is the only thing the browser talks to. It handles sign-in, serves every read from Postgres, and relays chain traffic, so policy has one place to live. It holds no key at all and warns at boot if one reaches it. Reads are pulled, changes are pushed: the worker notifies Postgres, the api listens and streams an event naming what moved, and the browser refetches rather than polls. The event names what changed and carries no data, so nothing on the wire needs authorising.
- **worker** does everything that touches money on chain. It holds a live websocket to Tempo, indexes AcmeUSD movements, mints settled onramps, and burns redemptions. It holds the issuer key and nothing else, and takes no public traffic.
- **postgres** holds users, payment intents, the dollar reserve ledger, and indexed chain events. The indexed events are derived, so `bun run acme index:replay` can rebuild them from the chain at any time.
- **cli** is the operator context. It is the only place all three keys legitimately meet, which is why it is separate from the running services.

### How money moves

Adding money and cashing out are mirror images, and the ordering is the safety property in both.

- *Adding money* records the intent, takes the payment, and only then authorizes a mint. The API cannot mint, so the worker does it and the indexer confirms it from the chain. Money exists before tokens do.
- *Cashing out* is the reverse. ACME cannot move first, because the tokens belong to the user and only their wallet can authorize the transfer. So the user sends tokens with a hashed memo identifying the redemption, the worker matches it, burns, and only then releases dollars. Tokens are burned before dollars leave.

A redemption settles only from the wallet that quoted it. The address is pinned at quote time, shown in the app, and checked again by the relay before broadcast. A chain transfer cannot be undone, so tokens from the wrong wallet come back by hand.

A database transaction and a chain transaction cannot be committed together. Doing the irreversible step second means a crash between them is always recoverable in the safe direction.

## What you need

| | why |
|---|---|
| [Docker](https://docs.docker.com/get-started/) with Compose | runs Postgres, the api, the worker and the web server |
| [Bun](https://bun.sh) 1.4 | runs the tests and the operator CLI |

[`just`](https://just.systems) is optional and lists its own tasks. Bun is not: the test suite is `bun test`, with no containerized equivalent. Only the CLI has one, where `docker compose run --rm cli …` replaces `bun run acme …`.

## Environment

Copy `.env.example` to `.env` and fill it in. Nothing has a dangerous default: a missing address leaves the app unbootstrapped rather than pointed somewhere wrong.

### Required

| variable | who reads it | where it comes from |
|---|---|---|
| `DATABASE_URL` | api, worker, cli | Postgres, `postgres://acme:acme@localhost:5432/acme` locally |
| `MEMO_SECRET` | api, worker, cli | `bun run acme admin:keys`. Must be identical everywhere, or no memo matches |
| `ISSUER_PRIVATE_KEY` | **worker only** | `bun run acme admin:keys` |
| `FEE_PAYER_PRIVATE_KEY` | cli only | `bun run acme admin:keys`. Funds the pools; no service reads it |
| `ADMIN_PRIVATE_KEY` | **cli only** | `bun run acme admin:keys` |
| `ACME_USD_ADDRESS` | api, worker, cli | `bun run acme token:create` |
| `ACME_USD_FROM_BLOCK` | worker, cli | `bun run acme token:create` |
| `ISSUER_ADDRESS` | api | `bun run acme token:bootstrap` |
| `ADMIN_ADDRESSES` | api | comma-separated wallets allowed on the admin page |
| `ADMIN_OPEN` | api | `true` makes every signed-in wallet an admin. Demo only |

`ADMIN_ADDRESSES` is easy to miss. It defaults to empty, which means nobody is an admin and `/admin/*` answers 403 to everyone, including you.

### Has a working default

| variable | default | notes |
|---|---|---|
| `APP_ORIGIN` | both local origins | Comma separated, first is canonical. Pins the SIWE domain and the cookie `Secure` flag, so a wrong value fails sign-in with no obvious cause |
| `TEMPO_RPC_URL` | `https://rpc.moderato.tempo.xyz` | |
| `TEMPO_WALLET_HOST` | `https://wallet.tempo.xyz` | |
| `PORT` | `8787` | The api's listen port |
| `API_UPSTREAM` | `api:8787` | Where nginx forwards `/api` |
| `NGINX_RESOLVER` | `127.0.0.11`, Docker's DNS, locally and on the VPS | DNS nginx uses to re-resolve the api each request |
| `VITE_API_URL` | `/api` | Baked into the bundle at build time. The default is correct for both compose and the VPS |
| `VITE_WALLET_HOST` | `https://wallet.tempo.xyz` | Also build time |
| `VITE_API_TARGET` | `http://localhost:8787` | Dev server proxy only |

Two more exist and **must not be set in production**. Compose and CI set both, because a test that proves a limit exists has to exhaust it, and one that proves a session times out has to outlive it.

| variable | set to | what it weakens |
|---|---|---|
| `RATE_LIMIT_WINDOW_MS` | `2000` in compose and CI | Shortens the limiter's window. Thresholds are unchanged, so the behaviour under test is the real one |
| `SESSION_IDLE_MS` | `4000` in compose and CI | Shortens the 30 minute idle timeout |

Neither has a production default: unset, the code uses 60s and 30 minutes.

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
| feePayer | none | cli only, to fund fee pools |

The admin key never reaches a server, which is only possible because pausing is a CLI action. If the issuer key leaks, the admin key revokes it, and `bootstrap` fails if the issuer ever holds `DEFAULT_ADMIN_ROLE`.

`MEMO_SECRET` is generated alongside them. It moves no money, it keys the memo tying an onchain movement to the row that authorized it, so every service needs the same value and rotating it orphans any redemption in flight.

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

Without Bun:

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

Caddy sits behind the `tls` profile, so `docker compose up` never starts it.

What HTTPS changes locally is the cookie's `Secure` flag and matching production's origin handling.

To develop against a secure origin:

```bash
docker compose --profile tls up -d caddy
docker compose cp caddy:/data/caddy/pki/authorities/local/root.crt /tmp/caddy-root.crt
sudo security add-trusted-cert -d -r trustRoot \
  -k /Library/Keychains/System.keychain /tmp/caddy-root.crt
```

`APP_ORIGIN` already lists both local origins, so just open https://localhost:8443.

Caddy generates its own CA and keeps it in the `caddy-data` volume. Removing that volume generates a new one, and the copy you trusted stops matching. The symptom is a certificate warning after everything worked before. Repeat the two commands above to trust the new root.

## Development without Docker

Postgres still runs in a container. Everything else can run on the host:

```bash
docker compose up -d postgres
bun install
bun run dev:api
bun run dev:worker
bun run dev:web
```

The Vite dev server proxies `/api` too, so dev matches production.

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
deploy/       web entrypoint and alert rules, Kamal config is in config/deploy.yml
docs/         DESIGN.md, the reasoning; PLAN.md, the working plan
```

## Sessions

Signing in sets an `HttpOnly; Secure; SameSite=Lax` cookie. Two clocks bound it: the SDK's absolute 24 hours, and a 30 minute idle timeout of ours. An idle session is deleted rather than merely refused, so it cannot be revived by a later request inside the absolute window.

The idle marker is written at most once every two minutes, which keeps the timeout accurate to within that interval without a database write on every request.

A session on its own cannot move money. No access key is requested at connect time, so every transfer needs a fresh passkey from the wallet. A stolen cookie exposes a balance and a history, nothing more.

## If something looks wrong

```bash
bun run acme admin:reconcile        # does the ledger agree with the chain
bun run acme index:replay --check   # is the indexer behind
bun run acme index:replay           # re-index from the chain, safe to repeat
docker compose logs -f worker
```


## Deploying

Kamal on our own VPS, released from CI when a pull request merges to `master`. See **[docs/DEPLOY.md](docs/DEPLOY.md)** for the app split, the secrets it needs, and what production alerts on.

## License

MIT. See [LICENSE](LICENSE).
