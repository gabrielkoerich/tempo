# AcmeUSD — stablecoin onramp/offramp on Tempo

> Working plan, kept in the repository because the assignment asks for the AI
> process artifacts. It is a record of what was decided and in what order, not a
> specification: where it disagrees with the code, the code is right.

## Context

ACME issues its own stablecoin on Tempo. Users create a wallet with a passkey, buy AcmeUSD with (stubbed) USD, send and receive it paying fees in AcmeUSD, and redeem back to USD. Admins see what ACME owes.

Graded on: correctness/safety, architecture, UX, and a design doc. USD is stubbed; everything on chain is real on Moderato testnet.

Reasoning and measurements live in `docs/DESIGN.md`. This file tracks the build.

## Decisions

| Decision | Choice |
|---|---|
| Structure | Vite SPA + Hono API + worker + Postgres, docker-compose |
| Liabilities | Retail vs business, from the provider at first payment, written once |
| Fees | Users pay in AcmeUSD, charged on top. No sponsorship |
| Offramp | `transferWithMemo` → indexer matches → issuer burns → USD released |
| Client ↔ chain | All traffic via our `/rpc` relay. Browser never reaches Tempo |
| Relay scope | Proxy + method allowlist + session + origin + sender check |
| Confirmation | Live WS subscription. Polling only backfills gaps |
| Keys | admin and feePayer with the operator, issuer on the worker. The api holds none |
| Controls | pause/unpause only. No supply cap, no freeze/seize |
| Default fee token | Explicit `feeToken` on every call. `setUserToken` planned, not built |
| Hosting | Fly. Three apps, one origin, Postgres a container we own |
| Releases | `master` is protected. PR + green `check` and `docker`, then merge deploys |

**Hard invariant: no unbacked coins.** Supply is created only by a settled
onramp and burned only by a settled redemption.

## Live state

- Deployed at **https://acme-usd.fly.dev**, three Fly apps in `iad`
- AcmeUSD at **`0x20C00000000000000000000067bd09f4379F0780`**, priced against pathUSD for fees
- admin `0xD23A…89c4` · issuer `0xeE59…9bd9` · feePayer `0xB125…Ac91`
- Fee pools were seeded with 500 pathUSD and 500 BetaUSD, both single-sided. Fees draw them down
- 428 tests · `bun run check` green · CI runs the same gate, then deploys
- Tests run against `acme_test`; they refuse to touch the live database

## Done

**Foundation**
- [x] bun workspaces, Dockerfile (4 services + ops profile), Postgres 18
- [x] Biome: `useBlockStatements`, `noUnusedImports`, import sorting
- [x] `bun run check` gate = lint + types + tests
- [x] `packages/shared`: money (branded units, no floats), memo codec
- [x] State machines for both flows, with transition tests

**Operator CLIs**
- [x] `keys` — generate the three keys
- [x] `faucet` — fund them (`--balances` for a read-only check)
- [x] `token:create` — create AcmeUSD, explicit `quoteToken: pathUSD`, `--dry-run`
- [x] `bootstrap` — grant roles, sample validators, seed fee pools; idempotent
- [x] `replay` — re-index from chain; `--check`, `--reset`, `--from/--to`

**On chain**
- [x] Token created with role separation asserted (issuer never `defaultAdmin`)
- [x] Fee pools seeded per *observed* validator preference, re-sampled each run

**API**
- [x] Postgres `Kv` (`take` = `DELETE … RETURNING`) + `Handler.webAuthn`
- [x] `/rpc` relay: allowlist, JSON-RPC errors, record-before-broadcast
- [x] `/config`, `/me`, `/balance`, `/activity`, `/admin/liabilities`, `/`
- [x] `/onramp`, `/onramp/:id`, `/onramps`, `/payment-methods`

**Worker**
- [x] WS subscription + backfill + 60s safety sweep
- [x] Minter: `SKIP LOCKED` claim, memo idempotency, `resolveStale`
- [x] `LISTEN/NOTIFY` so mints start immediately

**Frontend**
- [x] Sign-in via **Tempo Wallet** (`wallet.tempo.xyz`) + SIWE session
- [x] Onboarding, wallet with balance + activity
- [x] Add money: card form, test numbers shown, honest per-step progress
- [x] Send: fee estimate per recipient, send-max, `amount + maxFee` check
- [x] Cash out: quote → sign transfer → detect → burn → payout, with progress
- [x] Admin liabilities page with the reconciliation identity shown
- [x] Design system: statement feel, six-decimal money with de-emphasised tail
- [x] Permanent testnet marker; copy states dollars are simulated

**Code quality**
- [x] Strict TS: `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`,
      `noImplicitReturns` — caught a real defect in the money parser
- [x] Explicit return types on every exported function
- [x] Single-row reads use `db.query.<table>.findFirst`, not `select().limit(1)`

**Offramp**
- [x] `POST /offramp` quote → issuer address + memo; `/offramp/:id`, `/offramps`
- [x] Worker detects by memo, records `received_amount` as authoritative
- [x] Burn **then** payout; reserve debit unique per intent
- [x] `resolveStaleBurns`, `expireOfframps`
- [x] Retry cap + backoff on both minter and burner

**Failure injection (16 tests)**
- [x] Two workers race → exactly one mint
- [x] Lost response → stays in flight, no resubmit while deadline stands
- [x] Deadline passed + landed → recovered; + never landed → retryable
- [x] Retry after backoff mints once; retries capped
- [x] Reverted mint creates no supply
- [x] Already minted on chain → no second mint
- [x] Failed burn pays out nothing; double payout debits once
- [x] Worker offline → backfill closes the gap (verified on the live stack)

**Verified end to end**
- [x] Declined card → `payment_failed`, 0 reserve entries, nothing minted
- [x] Approved card → `minted`, supply 0 → 25, user balance 25
- [x] Same request twice → replayed, 1 reserve entry, 1 mint
- [x] Reserve covers supply exactly (difference 0)
- [x] Replay over indexed range → no duplicates, totals unchanged
- [x] Full redemption: send → detect → burn → payout, `feeToken` = AcmeUSD
- [x] Replay repairs memos written during the broken-subscription window

## Deployed and hardened since

**Shipped**
- [x] Fly: web + api in one app for the shared cookie origin, worker alone so it
      is the only holder of the issuer key, Postgres with no public IP
- [x] Deploy from CI: one image built with Buildx, the same digest released to
      both app configs, secrets synced from GitHub over stdin
- [x] Prometheus metrics for Fly's scraper and JSON logs from both services
- [x] Every process runs as `bun`; nginx starts with an empty environment so the
      public machine holds no secret it does not use
- [x] Memos encrypted and authenticated, not a plaintext intent id
- [x] Payment rails behind one interface; redemptions pay to a tokenized bank
      account rather than nowhere
- [x] Account type comes from the provider's KYC; onboarding deleted

**Bugs found after deploying, all fixed**
- [x] Indexer: live ingest parked the cursor at the unconfirmed head, which made
      the safety sweep a no-op during traffic and left reorged blocks unreadable
- [x] Re-reading a confirmed range is now authoritative, so `replay` repairs
      rather than only appends
- [x] Sign-in: wrong verify endpoint, missing `address` field, and no route back
      from connected-but-not-signed-in
- [x] Wallet opened the marketing site, not the dialog; iframe mount silently
      killed by `X-Frame-Options`
- [x] `??` kept an empty `VITE_WALLET_HOST`, shipping a bundle with no wallet

## Audited, then fixed

An edge-case pass over the whole system, and a headless browser driven over the
deployed app. Both found things reading the code had not.

**Money**
- [x] A self-payment counted as income. `balanceOf` summed with one `case`,
      which stops at its first true branch, so a transfer to your own address
      took the credit and never reached the debit. `liabilities` derived the
      same number a different way and was right, which is how they disagreed
- [x] A redemption funded twice settled once and held the rest. Now reported as
      `overfunded_redemption`; the wrong-wallet check could not see it because
      the sender is the right one
- [x] An onramp that never got as far as a charge sat in `created` forever and
      read as money on its way. Expires after fifteen minutes, and only that
      state: past it the money was taken and the row is owed a mint or an
      operator

**What the API says**
- [x] `/balance` and `/activity` answered for any address a signed-in caller
      named. Own address only, admins included: nothing in the admin pages reads
      one person's activity
- [x] Activity returned the intent id behind every redemption, which is exactly
      what the memo encryption exists to hide. It returns `kind: 'redemption'`
- [x] `/me` returned the users table primary key, which nothing read
- [x] Two accounts signed in for real, one trying to read the other across every
      endpoint. Every earlier authorization test asked what happens with no
      session, which is the easy half

**Structure, with the tests the structure allowed**
- [x] Session rules out of `createApp` into `createViewer`: a function of a
      store and a session lookup, so idle expiry and every authorization branch
      are reachable without HTTP
- [x] The six intent routes behind one `requireProfile`; `createApp` 536 → 313
- [x] Serializers into their own module, with tests that spread every sensitive
      column over the input and assert none comes out
- [x] `CashOut` split into `useRedemption` and `RedemptionProgress`; which step
      is working is `stepsFor(status)` rather than a ternary inside the markup

**UI, from driving it rather than reading it**
- [x] A cash out read as a payment to an opaque address: the transfer carries the
      memo and the burn has the issuer as sender, so neither said "cash out"
- [x] Pending and chain rows formatted dates differently, so "8:57 AM" sat next
      to "08:34 AM" in one list
- [x] Activity paged on the sort key. An offset repeats a row and skips the one
      it displaced every time a mint lands between two requests
- [x] A redemption has a URL, `/cash-out/:id`, and open ones are rows on the
      wallet. It outlives the tab it was started in
- [x] The working step spins; a dot for both waiting and working said nothing
- [x] Amount fields took `aisjdiajsdi` and objected only at submit
- [x] Reloading while signed in flashed the sign-in button

## To do

**Correctness and safety**
- [x] Fee sponsorship removed, with the key it needed. The api signs nothing now
- [x] `submissions` dropped. Written by a path that never ran, and the chain is
      already the record for a user send
- [x] `/rpc` closed. It answered anyone, and CORS does not stop a caller that is
      not a browser, so the node ACME pays for was a free public gateway. Now a
      session for everything but the two quote methods the signed-out page needs,
      plus an `Origin` check. `APP_ORIGIN` takes a list, since the app answers on
      two origins locally
- [ ] Dead code and dead schema. `addressFromPublicKey` was exported and never
      called, and the comment above `kv_entries` described data that has never
      been in it. Worth a pass over columns, tables and exports for others

- [x] Rate limiter on every API method
- [x] Security audit against the OWASP API Top 10, on the real code
- [x] Rate limiter into Postgres, so every api machine shares one count. It was
      a per-process `Map`, exact on one machine and doubling when the standby
      autostarts, which load is what triggers
- [ ] Return an overfunded redemption automatically. The owner is unambiguous
      (`fromAddress = senderAddress`), so it needs a row per surplus arrival
      keyed on its tx hash, a committed deadline and a retry cap: the same
      machinery a redemption has. Misdirected stays manual, the owner is not
      knowable
- [ ] Admin audit log. Nothing records which admin read what
- [ ] Worker runs the reconciler periodically; needs `reconcile` and
      `liabilities` lifted into a shared package first
- [ ] Worker re-seeds pools as validator preferences shift
- [ ] Split `reconcile` (complexity 21) and `bootstrap` (33). Both are sequences
      of independent steps, so the lint rule is overridden for the CLI rather
      than refactoring the code that grants roles and seeds pools
- [x] Advisory lock around the indexer sweep. `SKIP LOCKED` covers work claimed
      row by row; the sweep claims nothing and rewrites a block range, so two
      overlapping would delete and reinsert the same range. Session scoped on a
      reserved connection, not transaction scoped: the pass spans chain RPC
      calls and holding a transaction across those blocks vacuum
- [x] Fees are labelled what they are. "Accumulated earnings" claimed a profit
      nothing had measured: users pay fees in AcmeUSD, and every cost behind
      them is pathUSD. What ACME spends now sits beside the sheet in its own
      currency, as balances rather than spend
- [x] Record gas per transaction. Mint and burn receipts carry it, so the cost
      lands on the intent that caused it and the sheet sums it
- [x] Surface `/admin/reconcile` findings on the page
- [x] Balance sheet: assets against liabilities and equity, equal by construction
- [ ] Fee-pool health, since a dry pool blocks every user transaction
- Pause / unpause deliberately stays a CLI action. Putting it on the page would
  mean the key that can halt the token sits warm in a public service, which is a
  standing risk traded for saving an operator a terminal

**UI**
- [x] Push instead of poll. An idle wallet went from 21 requests in 30 seconds
      to none, and a settlement lands the moment it happens rather than up to
      eight seconds later. Polling stays as the fallback for a dropped stream,
      which is why the intervals behind it are long rather than absent
- [x] Cash out takes its fee from the amount rather than on top, so the balance
      is the largest thing anyone can type and typing it works
- [ ] Batch `fee.setUserToken(AcmeUSD)` into the first send via `calls`
- [ ] Optimistic *unconfirmed* row in activity, flipped by the indexer
- [ ] Decide whether a failed onramp should age out of the activity list

**Operations**
- [ ] `acme-usd-worker` has a second machine, stopped. The config commits to one
      and the platform should agree with the file
- [ ] **Nothing alerts.** The rules exist in `deploy/grafana/alerting.yaml` and
      are not deployed: Fly's Grafana is the OSS build against a query-only
      Prometheus, so it cannot be provisioned from a file and someone has to
      import them through its UI. Unplanned rather than scheduled, since the
      metrics and the reconciler already run on every scrape and a human is
      reading the admin page. It is what stands between a silent failure and
      somebody noticing

**Not built, and the reason**
- Chargeback defences: hold periods, velocity limits by account age, 3-D Secure,
  identity tied to the funding instrument. The largest gap in the design and the
  most likely way a real deployment loses money, since a card payment reverses
  for months and a chain transfer never does. Detected but not prevented: a
  chargeback is a reserve debit with no burn, so `under_reserved` fires and
  reports a loss that already happened. The stubbed rail cannot produce one, and
  the mitigation is a product decision about hold periods rather than code
- A payment webhook. The stubbed rail charges synchronously, so there is no
  out-of-band signal to receive. With a real provider the webhook is what
  settles an intent whose HTTP response was lost; `charge_attempted_at` and the
  `charge_outcome_unknown` check exist so that case is visible rather than
  silently expired in the meantime
- Redis, for the kv, sessions, cache and events. It is a better fit for three
  of those: `INCR` with a native TTL is the whole rate limiter, and Streams
  give the consumer groups and offsets `LISTEN/NOTIFY` cannot. It is not worth
  a second stateful service here: one database means one backup story and one
  failure domain. The trigger for the move is write amplification: a rate
  limit write now sits in front of every request, on the database that records
  the money. `kv_entries` is not a reason to stay, contrary to what this file
  said before: it holds challenges, sessions and idle markers, all with
  expiries, and no credential material at all
- A real message broker. `LISTEN/NOTIFY` is pub/sub, not a queue: the table
  plus `SKIP LOCKED` is the queue, and the 3 second poll is what makes a lost
  notification survivable. SQS, Pub/Sub, Redis Streams or Kafka would buy
  durable delivery, consumer offsets, retries and fan-out, all of which this
  hand-rolls or does without. Fine at this volume, and the first thing to
  replace when minting is the bottleneck or a second consumer appears
- Freeze and blocklist. Neither is in the spec, and a stablecoin that can freeze
  an address needs a policy for who decides and on what evidence before it needs
  the code
- Scoped access keys at connect, so a send skips the passkey prompt. Needs the
  wagmi config built after `/config` resolves, since the scope names the token

## Improvements worth making

Not defects. Mostly the same goal: code that works but no test can reach, and
the shape that keeps it out of reach.

**Make the worker loop testable.** `apps/worker/src/index.ts` is the only file
in the worker at 0% coverage, while `burner`, `minter` and `indexer` sit at
83-99%. That is not a coincidence and not a line count: importing the file
starts intervals, opens a WebSocket and connects to the chain, so a test cannot
reach any of it. Roughly 135 of its 361 lines are domain logic (`runWork`,
`catchUp`, `audit`, `announce`, `collect`) that closes over module-scope
globals, which is what makes them unreachable.

The goal is coverage of that logic, not a smaller file. Taking `{ db, pg,
clients, token }` as arguments is what makes it callable from a test; moving it
to `passes.ts` is only where it lands afterwards. Judge the change by whether
those 135 lines end up covered, not by what `index.ts` weighs.

Order matters: extract, then test, and keep the extraction a pure move. This is
the settlement loop, and `tsc` catches a threading mistake but not a logic
slip.

**Rename `publishChange` to `notifyChange`.** The mechanism is Postgres
`NOTIFY`, and "publish" is generic pub/sub vocabulary, so grepping the worker
for `pg.notify` finds nothing. The wrapper itself earns its place: it holds the
channel, the JSON encoding, and the decision that a failed notify is never
fatal.

**Cover the frontend.** 39 of 70 source files are never loaded by a test, ~4700
lines: all of `apps/cli`, every page but `Wallet`, most `lib` hooks. `Form.tsx`
and `RedemptionProgress.tsx` are at ~10% of lines. `relay.ts` is 55%, which
matters most since it is the access gate.

**Drop `ox` back to `^0.14.44`.** Every transitive consumer pins 0.14.x: viem,
accounts, tempo.ts, webauthx, wata, mppx. We are the only thing on 1.7.5, so the
bump bought a second major of a signing library for no benefit.

**Four tests fail together and pass alone.** `SESSION_IDLE_MS=4000` expires a
session created earlier in the run. Shared server state, not a runner problem,
so `--isolate` does not fix it.

## Verification to repeat before delivery

- `docker compose up` from a clean clone, then the operator sequence
- Full passkey → onramp → send → cash out → admin reconciles, in a browser.
  Add money and cash out have now been driven by hand through the deployed app,
  and every screen has been driven headless. **Send has not**, and it is the one
  flow no human has walked
- Failure injection: kill worker mid-mint (exactly one mint); declined payment;
  expired `validBefore`; drained fee pool; replayed range; dropped WS socket
