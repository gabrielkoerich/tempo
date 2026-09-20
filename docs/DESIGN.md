# AcmeUSD design notes

## What this is

AcmeUSD is a stablecoin that ACME issues on Tempo. Users create a wallet with a passkey. They buy AcmeUSD with dollars, send it to anyone, and redeem it back. Admins see what ACME owes.

Dollar movement is simulated. Everything on chain is real, on Tempo Moderato testnet, chain 42431.

## The invariant everything serves

**No unbacked coins.** Every AcmeUSD matches dollars a user paid.

Supply is created only by a settled onramp. It is burned only by a settled redemption. Three rules follow:

- `bootstrap` mints nothing. It creates the token, takes the issuer role, and stocks fee liquidity. Supply stays at 0 until a user pays.
- A mint happens only after the payment authorizes.
- Dollars are released only after the burn confirms.

Seeding fee liquidity costs no minted supply. That removes the one place this invariant was under pressure.

### The two state machines

A database transaction and a chain transaction cannot be committed together, so each flow is a sequence of durable states where the transition commits **before** the side effect it authorizes. A crash lands on a state that says what has and has not happened, and the worker resumes from it.

Transitions are declared in one table, not implied by scattered `if`s, so "what may follow this" is a fact with a test.

```mermaid
stateDiagram-v2
    direction LR
    [*] --> created
    created --> payment_authorized: card settles
    created --> payment_failed: declined
    payment_authorized --> mint_pending: signed and recorded
    mint_pending --> minted: log indexed
    mint_pending --> mint_failed: reverted, or deadline passed
    mint_failed --> mint_pending: retry, capped
    created --> expired
    payment_authorized --> expired
    mint_failed --> expired
    minted --> [*]
    payment_failed --> [*]
    expired --> [*]
```

`payment_authorized` commits before any mint is attempted, so a mint can never precede the dollars behind it. `mint_failed` is retryable because the tokens were never created, so trying again cannot double.

```mermaid
stateDiagram-v2
    direction LR
    [*] --> awaiting_transfer: quoted
    awaiting_transfer --> transfer_detected: memo matched
    transfer_detected --> burn_pending: signed and recorded
    burn_pending --> burned: log indexed
    burn_pending --> burn_failed: reverted, or deadline passed
    burn_failed --> burn_pending: retry, capped
    burned --> payout_sent: dollars released
    awaiting_transfer --> expired: never funded
    payout_sent --> [*]
    expired --> [*]
```

`burned` commits before any payout, so ACME never pays out against supply that still exists. `burn_failed` is retryable because the issuer holds the tokens and they still exist.

Note what is missing from the second diagram. Nothing returns from `payout_sent`, and nothing skips from `transfer_detected` to `payout_sent`. The burn is what makes the payout safe, so it cannot be skipped.

## Topology

```text
browser ──► web (nginx, Vite SPA)
   │
   └──────► api (Hono on Bun)          the browser's only network peer
              ├─ /auth        SIWE sign-in against Tempo Wallet
              ├─ /rpc         relay to Tempo, allowlisted methods only
              └─ REST         reads served from Postgres
                    │
worker (Bun) ───────┤  live WS subscription on AcmeUSD
   │                │  mints, burns, monitors fee pools
   └────────────────┴──► postgres  [volume]
```

Four containers by default: `postgres`, `api`, `worker` and `web`. `cli` and `caddy` sit behind the `ops` and `tls` profiles, so nothing starts them by accident.

One `server` image runs the api, the worker and the CLI; they differ only by command. nginx serves the built SPA and proxies `/api` to the api process, which keeps everything on one origin.

The relay holds no key and signs nothing. It forwards, and it refuses. Sponsorship used to live here and is gone, for the reasons below.

### The browser never talks to Tempo

Balances and activity come from Postgres, filled by the indexer. The only chain reads a page makes are fee quotes, which have to be live: gas price, and the gas an unseen recipient costs.

Writes are subtler. A passkey signs in the browser. That is what makes the wallet non-custodial. But the surrounding RPC traffic does not have to start there. The wagmi transport points at our own `/rpc`, which proxies to Tempo.

So the browser has one network peer for everything it fetches. That buys one place to apply policy and to swap RPC providers without shipping frontend code.

It costs us the send path, and it makes us responsible for who may use the node we pay for. `/rpc` takes an allowlist, deliberately narrow and extended as features land, and two access checks described below.

A wallet signs and submits through its own provider, so a user's send does not pass through here at all. The envelope check below is written and does not fire, which the `submissions` measurement proved. It records nothing: the indexer is what makes a send reconcilable, because it sees the transaction whether or not the browser survived.

**It never recorded a user send, and the table is gone.** `submissions` held no rows against seven transfers on chain. The hook was correct and fired on both broadcast methods; nothing reached it, because a wallet signs and submits through its own provider. That is ordinary EIP-1193: the wallet is the provider for writes, and our transport serves the reads the app makes itself.

So "the browser never talks to Tempo" holds for reads and not for writes. Recording a user send bought nothing anyway: the chain is already the record, and a send that never lands owes nobody anything. Where the ordering genuinely matters is the treasury, and that never used this table, it uses `onramps.tx_hash` and `offramps.burn_tx_hash` with `valid_before`.

## Keys and roles

One key holding every power is the obvious failure for an issuer. If it leaks, an attacker mints without limit. You cannot revoke them, because the key that would revoke them is the one they stole.

The Tempo docs say to use different addresses for different roles. There are three, and the cost is three keys to fund and manage:

| key | roles | used by | exposure |
|---|---|---|---|
| **admin** | `defaultAdmin`, `pause`, `unpause` | bootstrap and the CLI, never a server | cold-ish |
| **issuer** | `issuer` | worker | hot |
| **feePayer** | none | cli, to fund fee pools | operator |

The split makes a leak survivable. The issuer key mints and burns but cannot grant roles. A compromised worker is cut off by the admin key revoking `ISSUER_ROLE`. Bootstrap asserts this and fails if the issuer ever holds `DEFAULT_ADMIN_ROLE`.

Least privilege reaches the container boundary. The api holds no key: it cannot mint, cannot pause or grant a role, and signs nothing. `worker` gets only the issuer key. Both warn at boot if any key reaches them anyway.

Sponsorship is what the api used to hold a key for, and it is gone. It could only fire for a user holding less AcmeUSD than one fee. That is dust. A new account holds nothing and needs no gas, since the first mint is ACME's own transaction, and after it they always hold AcmeUSD. It also could not fire at all, since a wallet signs and submits through its own provider and the relay never sees the send. A signing key in a public service, for a feature that serves dust and does not fire, is not worth it.

The issuer address doubles as the redemption address. Burning needs `ISSUER_ROLE` over the caller's own balance. Redeemed tokens must land somewhere that can burn them.

**We never hold a passkey, or anything derived from one.** The wallet owns the credential and the browser signs with it. A SIWE signature arrives and the address is recovered from it, so there is no key material, no credential id, and nothing to lose if the session store is emptied.

**The admin key is not deployed at all.** No running service holds the key that can pause the token or grant a role. That is only possible because pausing is a CLI action: a button would have meant the key sitting warm in the API, a standing risk traded for saving an operator a terminal. Whoever needs it in an emergency already has operator access.

If it ever needs to reach a page, it belongs behind an HSM or a multisig rather than an environment variable. Tempo supports native multisig accounts.

### Controls we built, and did not

**Pause and unpause** run from the CLI, so the key that performs them never reaches a server. `transferFeePostTx` still settles while paused, so pausing strands no in-flight transaction.

Not built, because the assignment states no compliance requirement:

- **Supply cap** would bound how much a compromised issuer could mint. Cheap to add, and the natural next control.
- **Freeze and seize** would let ACME block an address and burn its balance. Normal for a regulated stablecoin. It is also the power to confiscate user funds, so it should be a deliberate product decision.

## Fee model

"Pay fees using AcmeUSD" has a hidden dependency. Validators are paid in their own preferred stablecoin, and the enshrined Fee AMM converts the user's fee token into it. If no pool can make that conversion the transaction is rejected, not repriced.

Without seeded liquidity, nobody can transact in AcmeUSD at all.

### Pools are seeded with validator tokens only

`FeeAMM.mint(userToken, validatorToken, amountValidatorToken, to)` is single-sided. It deposits only the validator token and emits `Mint` with `amountUserToken = 0`. Measured on a fresh pool:

```text
before   reserveUserToken=0  reserveValidatorToken=0
seed 500 pathUSD
after    reserveUserToken=0  reserveValidatorToken=500000000
```

Providing fee liquidity never requires minting AcmeUSD. The AcmeUSD side fills from real user fees. This keeps the no-unbacked-coins rule free of exceptions.

### Which validator token

The Tempo docs are explicit, and the guidance is right:

> To determine which validator tokens are needed, sample recent blocks and check
> the miner's preferred fee token [...] On mainnet, this token mix is different
> and subject to change.

Runtime sampling is the documented approach, not a workaround. Two details in the docs are stale, and both cost real debugging time.

The prose names the method `getValidatorToken`; the FeeManager ABI exposes `validatorTokens(address)`, and the documented name throws `AbiFunctionNotFoundError`.

The prose also says Moderato validators accept pathUSD and AlphaUSD, and the sample seeds AlphaUSD. Sampling 150 consecutive blocks across 14 validators:

| token | blocks |
|---|---|
| pathUSD | 141/150 |
| BetaUSD | 9/150 |
| AlphaUSD | **0/150** |

AlphaUSD never appears. Seeding it produced a hard rejection on every transfer:

```text
insufficient liquidity in FeeAMM pool to swap fee tokens
for user token AcmeUSD (required: 326393)
```

So `bootstrap` samples at runtime and seeds a pool per preference observed. The mix shifts with the validator set, and a single hardcoded pool fails only when a validator with a different preference proposes the block: intermittent, traffic-dependent, and easy to misdiagnose as a fluke.

### Sample size matters

The first sample size was 20 blocks. BetaUSD runs at about 7%. A 20-block sample misses it entirely about 29% of the time, which is `0.94^20`.

That happened. A bootstrap run saw pathUSD 20/20 and seeded one pool. Sampling is now 100 blocks, which drops the miss rate to about 0.2%. A live run confirmed the mix: pathUSD 93, BetaUSD 7.

### Proof the requirement is met

A wallet holding zero validator tokens sent AcmeUSD:

```text
user AcmeUSD : 100        user pathUSD : 0        user AlphaUSD: 0
transfer 25 AcmeUSD -> status success
receipt.feeToken = 0x20c0…AcmeUSD
user AcmeUSD : 74.734454  recipient: 25   (fee 0.265546 AcmeUSD)
pool: userReserve 0 -> 265546, validatorReserve 500000000 -> 499735251
```

The pool absorbed the fee in AcmeUSD. It paid the validator 264,749 pathUSD, the 0.9970 fixed rate from the Fee AMM spec.

### Account creation dominates fees

Tempo charges 250,000 gas to create an account. That swamps the transfer cost:

| transfer | gas | fee |
|---|---|---|
| to a new address | 530,430 | 0.265534 AcmeUSD, about 27c |
| to an existing address | 31,130 | 0.015584 AcmeUSD, about 1.6c |

A 17x difference. Three consequences:

- The send screen shows the fee. Paying someone for the first time costs meaningfully more and should not surprise anyone.
- Redemptions go to the issuer, which always exists, so they stay cheap.
- The onramp mint into a fresh wallet pays the one-time 27c. ACME absorbs it, because the user holds no AcmeUSD yet.

### The treasury cannot pay fees in AcmeUSD

A treasury transaction with `feeToken: AcmeUSD` fails:

```text
insufficient funds for gas * price + value: have 0 want 284882
```

The treasury holds no AcmeUSD and must not: holding any would mean minting supply no user paid for. So the split is structural. Users pay in AcmeUSD, the treasury pays in pathUSD from the faucet.

### Default fee token for users

`setUserToken` records an account-level fee preference on chain. A wallet then pays fees in AcmeUSD without the app specifying it.

It is account scoped, so ACME cannot set it for a user. The user must sign it. Rather than spend a passkey prompt during onboarding, the plan is to batch it into the user's first send. **This is not built**, and the shape it would take is:

```ts
calls: [
  fee.setUserToken(acmeUsd),
  token.transfer(to, amount),
]
```

One signature, one fee, no extra step. It stays unbuilt because inside our app it changes nothing: every call passes an explicit `feeToken`, so fees are already paid in AcmeUSD. It matters outside our app, where the EVM fallback would reach for pathUSD the user does not hold.

## What the database holds

```mermaid
erDiagram
    users ||--o{ onramps : "owns"
    users ||--o{ offramps : "owns"
    onramps ||--o| reserve_entries : "credits once"
    offramps ||--o| reserve_entries : "debits once"
    token_events }o..o| onramps : "intent_id, no FK"
    token_events }o..o| offramps : "intent_id, no FK"

    users {
        uuid id PK
        text address UK "lowercase hex"
        text account_type "retail, business, or null until KYC"
    }
    onramps {
        uuid id PK "the idempotency key, and the memo"
        uuid user_id FK
        numeric amount "base units, never a float"
        text status "the state machine above"
        text tx_hash "recorded before broadcast"
    }
    offramps {
        uuid id PK
        uuid user_id FK
        text sender_address "pinned at quote, checked on arrival"
        numeric received_amount "what arrived, not what was asked"
        text payout_token "a bank token, never an account number"
    }
    reserve_entries {
        uuid id PK
        uuid onramp_id FK "unique"
        uuid offramp_id FK "unique"
        bigint delta_cents "the dollar ledger"
    }
    token_events {
        text tx_hash PK
        int log_index PK
        text kind "mint, burn, transfer, fee"
        uuid intent_id "decoded from the memo"
    }
```

Three things in that diagram are load-bearing.

**`intent_id` is not a foreign key.** It is decoded from an on-chain memo, and anyone can put bytes in a memo field. A constraint would make an indexer write fail on a stranger's transfer; instead the column is a soft link, and a memo that matches nothing stays null.

**The unique indexes on `reserve_entries` are the double-spend guard.** One row per onramp and one per offramp, enforced by the database, not by remembering to check. The failure injection test that runs the payout step twice passes because the second insert cannot exist.

**An intent id is also the memo.** The same UUID is the idempotency key for the API, the row's primary key, and, encrypted, the 32 bytes that identify the movement on chain. One identifier the whole way through, which is what lets a retry be recognised at any layer.

Only `users`, `onramps`, `offramps` and `reserve_entries` are authoritative. `token_events` and `indexer_cursor` are derived from the chain and `bun run acme index:replay` rebuilds them. `kv_entries` holds sessions and challenges, all of it expiring, and `rate_limits` one row per caller per window.

## Money is integers, all the way down

No column has a fractional scale. `numeric(78,0)` is arbitrary precision with zero decimal places, an integer wide enough for uint256's 78 digits. $25.50 is stored as `25500000` base units, never as `25.50`.

Verified, not assumed: `2^256 - 1` returns all 78 digits unchanged, `sum()` over it stays exact, and `2^53 + 1`, the first integer a float64 cannot represent, survives a round trip. The driver returns these as **strings**, so nothing is coerced. `JSON.stringify` throwing on a bigint is useful here, since it forces the wire format to be explicit.

Cents are `bigint`, not `integer`. A 32-bit column caps one row at about $21.4M, which an issuer would eventually hit and would be a poor thing to discover in production.

## Where Tempo differs from Ethereum

### Fees are charged on top, and a redemption takes them out of the amount

Calling `transfer` on a TIP-20 defaults the fee token to that same token. The docs are explicit that the amount is sent in full:

> the full amount of the token will be transferred **and** the sender's balance
> will be reduced by the amount spent in fees

Our measurement agrees. A wallet holding 100 AcmeUSD sent 25 and was left with 74.734454, not 75.

This is a correctness trap, not a cosmetic one. **A user can never send their whole balance.** A send-max button that fills in the full balance builds a transaction the network rejects. So the send screen computes `balance - maxFee`, and validates `amount + maxFee <= balance` before signing.

**A redemption inverts this deliberately.** On chain the fee still comes off the top, but "cash out 25" should mean 25 leaves the wallet, not 25 plus a fee, or typing your whole balance always fails. So `redeemable` subtracts the fee from the amount and floors the rest to whole cents, because a payout has to be expressible in dollars. The remainder stays in the wallet rather than disappearing. Same protocol behaviour, opposite direction in the interface, and MAX works on both screens for different reasons.

### The reservation is the gas limit, not the gas used

Before execution the protocol deducts `gas_limit * gas_price` and reserves that much Fee AMM liquidity. After execution it refunds the difference.

The balance check must use max fee, not expected fee. A user who can afford the actual cost but not the reservation still fails.

Send-max reserves the limit and is refunded the difference, so it leaves dust. That is correct. The UI does not pretend the balance reaches zero.

Liquidity is reserved per transaction. The spec notes that a sender's earlier transaction in the same block can exhaust reserves and revert the next one. Fee pool depth is a throughput constraint, not just a setup step.

### No native gas token

`eth_getBalance` returns a fixed, meaningless large number. `BALANCE`, `SELFBALANCE` and `CALLVALUE` are always 0.

Any UI that gates a send on native balance is reading a constant. Our balances come from indexed TIP-20 `Transfer` events, so this never reaches the interface.

### Non-TIP-20 calls fall back to pathUSD

If a wallet calls a contract that is not a TIP-20, the fee token defaults to pathUSD. Our users hold only AcmeUSD.

We avoid the cascade by sending Tempo Transactions with an explicit `feeToken`. The fee token is never inferred. Worth knowing before adding any feature that calls a non-TIP-20 contract from a user wallet.

## Confirming a transaction recorded before broadcast

The treasury writes a transaction hash to the database before sending it. If we crash, how do we learn whether it landed?

**The hash is fixed at signing, not at broadcast.** So it can be recorded first and resolved later. Confirmation comes from the chain, never from the broadcast call returning.

### Four states

After a crash we poll `eth_getTransactionReceipt` and compare chain time to the `validBefore` we signed with:

| receipt | chain time | conclusion |
|---|---|---|
| success | | **settled**, mark the intent done |
| reverted | | **failed**, terminal, record the reason |
| none | `< validBefore` | **unknown**, still landable, wait |
| none | `> validBefore` | **provably never landed**, safe to re-sign |

The last row is why expiring nonces matter.

### Why "not found" is otherwise unresolvable

With sequential nonces a missing receipt is permanently ambiguous. The transaction may sit in a mempool and be included later. Retrying risks a double mint. Not retrying strands the user's money. There is no safe choice.

Tempo removes the ambiguity. A transaction signed with `nonceKey = maxUint256` carries a `validBefore` deadline. The node rejects it once that passes. Verified against the live chain by signing, waiting, then submitting:

```text
chain time 1789623992 > validBefore 1789623982
rejected: 'valid_before' 1789623982 is too close to current time
          (min allowed: 1789623995)
```

Once chain time passes `validBefore` with no receipt, the outcome is decided. We sign with a 60s window, well inside the 300s protocol maximum.

### Why the order is sign, record, broadcast

Each crash window is safe, and only in this order:

- **After sign, before record.** Nothing was broadcast, so nothing can land.
- **After record, before broadcast.** A hash exists that was never sent. It expires and the retry path picks it up. Wasteful, never wrong.
- **After broadcast.** The hash is recorded, so polling resolves it.

Broadcasting before recording is the unsafe inversion. A crash there leaves a transaction that may land with nothing in our database pointing at it.

### Two independent confirmation paths

Hash polling is not the only route. Every treasury transaction carries the intent UUID in its 32-byte memo. The indexer can match a settled mint or burn to its intent from chain logs alone, even if the recorded hash were lost.

The reconciler compares the two views and reports disagreement.

In the normal case none of this runs. Tempo's sub-second finality makes synchronous submission practical, and `mintSync` returns the receipt in the same call. The machinery above is the recovery path.

## Confirmation is push, not poll

Polling a receipt is recovery, not the mechanism. Tempo pushes blocks and logs over `wss://rpc.moderato.tempo.xyz`. Measured over a 15s subscription to a busy token:

```text
Transfer logs received : 98 (first at +1229ms)
block notifications    : 24        (~0.6s per block)
```

The worker holds a live subscription on the AcmeUSD address. It settles intents the moment their logs arrive.

`eth_getLogs` only backfills the gap between the stored cursor and the head. That happens on cold start, after a disconnect, or if the socket goes quiet. Receipt polling is reserved for resolving one recorded hash.

A user sees a send as unconfirmed immediately, on the strength of the recorded hash. It flips to confirmed when the subscription delivers the log. The UI never waits on a poll loop.

The cost is that a socket cannot report its own silence, which is what the 60s sweep is for. `replay` rebuilds derived state from chain truth at any time.

### What a TIP-20 mint emits

Decoding a real mint receipt, one mint produces four logs:

```text
1. Transfer          0x0 -> recipient   5000000000
2. TransferWithMemo  0x0 -> recipient   5000000000  (+memo)
3. Mint              recipient          5000000000
4. Transfer          recipient -> 0xfeEC…  272543    <- the fee
```

Two things follow, and both are easy to get wrong.

**Logs 1 to 3 describe one movement.** Subscribing to all three counts the same supply change three times. `Transfer` is the source of truth: always emitted, and covering mints from the zero address and burns to it. `TransferWithMemo` is enrichment, matched to its `Transfer` in the same transaction. `Mint` and `Burn` are ignored for accounting.

**The fee is itself a `Transfer`.** Log 4 moves tokens to the Fee Manager, so summing transfers naively books fee payments as user payments. Any transfer to the Fee Manager is classified as a fee.

## Liabilities

Every AcmeUSD is a claim on ACME. The admin page splits claims by holder and reconciles the total against on-chain supply.

Holders are **retail** or **business**, classified by the payment provider at first payment rather than by asking. That is the split reported as personal versus business accounts.

Two balances are deliberately not user liabilities:

- **Fee Manager.** Fees users paid in AcmeUSD. They stay on the sheet because every AcmeUSD is a claim on ACME whoever holds it: a user paid dollars for these, those dollars are in the reserve, and spending the tokens moved the claim rather than ending it. Not revenue either, since they went to Tempo and not to us, so they sit in liabilities and the equity section states what ACME actually put in and spent.
- **Issuer.** Normally zero. It holds AcmeUSD only between a redemption arriving and its burn confirming.

A third bucket, **unattributed**, holds balances at addresses we have no record of. AcmeUSD is transferable, so a user can send it to someone who never signed up: a real claim, neither retail nor business. It should read zero, and reading non-zero is the signal.

Fee-pool liquidity does not appear, because seeding it mints no AcmeUSD. That keeps the identity clean:

```text
retail + business + feeManager + issuer + unattributed == totalSupply()
```

That equality is asserted by tests, not merely displayed. Alongside it the page shows reserve coverage, `reserve >= retail + business`, and any drift between what we recorded and what the chain says.

The page states it the way a company would: assets in order of liquidity, then liabilities, then equity as contributed capital and retained earnings. Retained earnings sit on the face of the sheet and read "accumulated deficit" while negative, which is the standard treatment for a debit balance and the reason the minus is there rather than in liabilities.

Revenue, when there is any, has to be recorded rather than derived. Taking it as the reserve less what is owed looks equivalent and is not: unbacked supply has the same shape, so the difference would be absorbed as earnings and both sides would agree however wrong the books were. A fee would be its own reserve entry and the identity would hold against claims plus recorded revenue.

Supply provenance is auditable without our bookkeeping. Every mint is a `Transfer` from the zero address, so scanning the token's logs reconstructs where every unit came from.

## The reconciler

Ten checks compare the chain against what we recorded. They deliberately do not trust our own bookkeeping.

| check | severity |
|---|---|
| customers hold more than the reserve covers | critical |
| indexed holdings do not match on-chain supply | critical |
| a mint with no onramp behind it | critical |
| an onramp marked minted with no mint indexed | warning |
| a payout with no burn recorded | critical |
| tokens received but unburned for over 10 minutes | critical |
| onramps past the retry cap | warning |
| a redemption funded from the wrong wallet | critical |
| a redemption funded more than once | critical |
| a charge whose outcome never came back | critical |

Two of these reproduce defects that actually happened. Both are covered by tests that recreate the exact conditions.

### Funded twice

A memo is an idempotency key, not an authorization. Nothing stops a wallet signing the same `transferWithMemo` again, and the second transfer is as real as the first: the tokens have left the user and are sitting with the issuer.

**Paying twice is already impossible.** `detectTransfers` updates `where id = ? and status = 'awaiting_transfer'`, a compare and set in one statement. The second arrival matches zero rows, so no burn and no payout follow it. Two workers racing the same arrival hit the same wall.

What is left is narrower: the surplus sits at the issuer owned by nobody in the ledger. The intent it names is paid, no new intent exists, so it is not a customer claim, not revenue, and not backing anything.

The wrong-wallet check cannot see it, because the sender is the right one. It needed its own check, comparing every arrival against the transaction hash that actually settled the intent.

**The two cases are not equally hard.** Overfunded joins on `fromAddress = offramps.senderAddress`, so by construction the surplus came from the wallet that owns the intent. There is nothing to decide: it goes back to that address. Misdirected is the opposite, a stranger's wallet carrying our memo, and that one is a judgement call.

So the automatic answer is a return, not a reversal. A chain transfer cannot be undone, but the issuer holds the tokens and can send them back. Returning needs the same machinery a redemption already has, because it is the same problem: a row per surplus arrival keyed on its transaction hash so it cannot be returned twice, a committed deadline so an unobserved send stays decidable, and a retry cap. That is why it is not a few lines, and why it is in the plan rather than in the code.

## Failure injection

The paths that matter for safety only run when something breaks. They are driven directly, not reached through the happy path. The `Minter` and `Burner` interfaces exist partly for this. A mock is the only way to make "the response never came back" reproducible.

| injected failure | asserted outcome |
|---|---|
| two workers claim the same intent | exactly one mint submitted |
| mint call throws, response lost | stays `mint_pending`, not retried |
| second pass while in flight | no resubmission |
| deadline passes, mint did land | recovered to `minted`, not repeated |
| deadline passes, mint never landed | `mint_failed`, retryable |
| retry after backoff | mints exactly once |
| retries exhausted | parked for an operator, not retried |
| mint reverts | `mint_failed`, no supply created |
| intent already minted on chain | no second mint, settled from the memo |
| burn throws | `burn_pending`, zero reserve debits |
| payout step run twice | one debit, enforced by unique index |
| worker offline during activity | backfill closes the gap on restart |
| replay over indexed range | no duplicates, totals unchanged |

## Four bugs worth recording

Each one kept the system working and said nothing. That is the pattern the reconciler exists for.

### The memo that vanished

The live subscription filtered to `Transfer`:

```ts
clients.socket.watchEvent({ address: token, event: transferEvent, ... })
```

A TIP-20 memo does not travel on `Transfer`. It travels on `TransferWithMemo`, a separate log. Filtering delivered every balance movement correctly and silently discarded the memo that identifies which intent a movement belongs to.

Nothing errored. Balances were right. The onramp appeared to work, because the minter learns its result from the `mintSync` receipt, not from the indexer.

What broke was everything downstream:

- `findMintedEvent`, the chain-side idempotency check, could never find a mint.
- `resolveStale` could not tell "landed" from "never landed".
- Redemptions matched by memo were never detected. They sat in `awaiting_transfer` until they expired. The user's tokens had already left their wallet.

That last case is the serious one. Money moves and the system does not notice.

Two fixes. The subscription now takes every log for the token. And `ingest` enriches a null memo on conflict, so a `replay` repairs history written during the broken period. That is how the stalled redemption recovered.

### Unbounded retries

`processOnramps` loops to its batch limit, and `mint_failed` was immediately re-claimable. A mint that always reverts retried five times per tick, forever. Each reverted attempt still pays a fee.

There is now a retry cap and a backoff window. Past the cap the intent stays in `mint_failed` for an operator. The test that caught it asserted one attempt and got five.

### Tests that shared a database with a live worker

Integration tests insert onramps in `payment_authorized`, the state the worker claims. Pointed at the live database, the **running worker minted them for real**. The test cleanup then deleted the intent.

That left 1.000000 AcmeUSD on chain with nothing backing it. The address was a fabricated hex string, not a keypair, so the tokens are stranded permanently.

Test fixtures and a live minter must never share a database. Tests now run against `acme_test`. `assertDisposableDatabase` refuses any database not named `*_test`, `*_e2e`, `*_tmp` or `*_scratch`.

The stray token could not be burned. It sits at an address nobody controls, and `burnAt` needs `BURN_AT_ROLE`, which was deliberately not granted. It was resolved the way an issuer resolves an erroneous issuance. ACME covered the shortfall, recorded as an operator adjustment in `reserve_entries`.

The token was later recreated for a clean ledger.

### The balance that counted a self-payment as income

`balanceOf` derives a balance by summing indexed movement:

```sql
case when to_address   = me then  amount
     when from_address = me then -amount
     else 0 end
```

`CASE` stops at its first true branch. In a transfer where the address is both sender and recipient, "to me" matches, the credit is taken, and the debit is never reached. Paying yourself added the full amount to your balance out of nothing. Doing it again doubled it.

The chain was never wrong, and the phantom could not be withdrawn: a transfer still has to clear on chain against the real balance. But `canAfford` and send-max are computed from this number, so it would offer amounts that revert and charge the user gas to learn that.

`liabilities` derives balances a different way, as a `UNION ALL` of credits and debits, and was right the whole time. Two definitions of one number is how they came to disagree.

The lesson is narrower than "test your queries". `liabilities` and `reconcile` had tests. `balanceOf` and `activityFor` had none, and those were the two that were wrong. The query with no test was the query with the bug.

## Decisions and tradeoffs

Every entry below is a choice, with what it gave up.

### Wallet and passkeys: Tempo Wallet

**Chosen:** the hosted wallet at `wallet.tempo.xyz`, with SIWE to authenticate our own API.

The first implementation ran the WebAuthn ceremony itself. It worked, but it meant owning credential storage, device recovery and the relying-party id. If `rpId` is wrong at deploy time, **every wallet becomes unreachable**. That is a large, irreversible failure to take on for an app that holds money.

Delegating removes that class of problem. It also gives users an account that works in any Tempo app.

That buys a hard dependency on a service we do not run, plus an extra sign-in step. Connecting proves nothing to our backend, so the wallet signs a SIWE challenge and we bind that address to a session.

SIWE domain binding is pinned to an explicit origin, not the request `Host` header. The SDK refuses to start otherwise. A header an attacker controls is not a security boundary.

### Redemption: transfer then burn

**Chosen:** the user transfers to the issuer, and the issuer burns what it received.

TIP-20 has three burn paths:

| function | burns from | gated by |
|---|---|---|
| `burn` | the caller's own balance | `ISSUER_ROLE` |
| `burnBlocked` | another address, only if policy-blocked | `BURN_BLOCKED_ROLE` |
| `burnAt` | **any address, no restriction** | `BURN_AT_ROLE` |

`burnAt` would make redemption one step. It is not available. `BURN_AT_ROLE()` reverts on the deployed token and viem does not carry it, so TIP-1006 has not reached Moderato.

We would not use it anyway. It is the power to delete any user's money with no consent and no policy check. The TIP's own rationale is bridges burning tokens they already custody. The same reasoning kept freeze and seize out.

The real alternative is `permit`, EIP-2612, which **is** available. The user signs an off-chain permit and the issuer pulls and burns in one sponsored transaction. Better UX: one signature, no user gas.

We did not choose it because the user then never broadcasts anything. "Users pay fees in AcmeUSD" is an explicit requirement, and our flow demonstrates it on chain. A real redemption receipt shows `feeToken` is AcmeUSD. Permit is the natural production upgrade once that no longer needs proving.

The cost of transfer then burn is two on-chain transactions, plus a window where the user's tokens sit with the issuer. The same deadline machinery bounds that window, and the tokens are visible on chain throughout.

### Money before tokens, tokens before money

**Chosen:** `payment_authorized` commits before any mint. `burned` commits before any payout.

A database transaction and a chain transaction cannot commit together. One must be durable first. Putting the irreversible step second means a crash between them is recoverable in the safe direction. Money taken but not minted is a retry. Minted but not recorded is found by memo.

The reverse order would create supply nobody paid for, or pay out against supply that still exists.

So an onramp is not instant in the strict sense. The API returns when the payment is durable, not when tokens exist. `LISTEN/NOTIFY` closes that to about a second. The UI says so.

### One stateful service, not two

**Chosen:** Postgres holds the ledger, sessions and the rate limit counters, and carries the change events the browser is pushed. One stateful service, where three of those four jobs have a better tool.

Redis is the better tool for most of that list. `INCR` with a native TTL is the entire rate limiter, with no row to collect and no write landing on the database that records the money. Sessions are a cache with an expiry, which is what Redis is. Streams would give the consumer groups and offsets that `LISTEN/NOTIFY` structurally cannot.

It is still one service too many here. One database means one backup story, one failure domain, one thing to restore. The seams are narrow enough that changing this is a small day's work: the limiter is one function, and sessions already sit behind a `Kv` interface.

`kv_entries` holds no credential material, whatever its schema comment used to claim. `Handler.webAuthn` is never mounted and sign-in recovers the address from a SIWE signature, so the table is challenges, sessions and idle markers, all expiring. Losing it signs everyone out and costs nothing else, which makes it the easiest thing here to move rather than the hardest.

The trigger for moving is not user count. It is write amplification. A rate limit write now sits in front of every request, against the database that holds the money, and that coupling is what eventually forces the split.

Updates are pushed, not polled. Here the measurement argued the other way. Polling cost an idle wallet 21 requests every 30 seconds, and a watched redemption about 13 every 20. That is a lot of traffic for data that changes a few times a day. The worker already sees every settlement and `LISTEN/NOTIFY` already carries signals between services, so the api holds a stream per session and pushes "something changed" for the client to refetch. Idle now costs nothing.

The price was paid in operational detail rather than in code: a long-lived connection per tab, `proxy_buffering off` in nginx, a 25 second heartbeat to keep intermediaries from closing an idle stream, and an api machine that can no longer suspend. The event names what changed and never carries the data, so nothing on the wire needs authorising and a missed signal costs latency rather than correctness.

### Counting requests in the database

**Chosen:** one row per caller per window in Postgres, incremented with a single upsert.

A `Map` in each process was honest and wrong. Each api machine kept its own tally, so the effective limit multiplied by the number of instances, and the thing that starts a second instance is load, which is exactly when a limit matters.

The window is part of the key, which makes it fixed, not sliding. A fixed window admits at most two limits worth of traffic across a boundary, and buys an increment that is one statement: `insert ... on conflict do update set count = count + 1 returning count`. Two machines incrementing together cannot both read the same value and write it back, because neither reads.

Every request now pays for a write, against the database that records the money. Rows outlive their window, so the worker collects them instead of every request paying for a delete.

Redis would be a better fit for this one thing: `INCR` with a native TTL is the whole feature, with no row to collect and no write against the ledger's database. It is not worth a second stateful service yet, and the seam is one function, so the day that changes is a small day.

### The queue is a table, not a broker

**Chosen:** the `onramps` table claimed with `FOR UPDATE ... SKIP LOCKED`, woken by `LISTEN/NOTIFY`, with a 3 second poll behind it.

`LISTEN/NOTIFY` is pub/sub, not a queue, and the difference is the whole reason the poll exists. A notification is not durable, is not acknowledged, is never redelivered, and is scoped to a connection: if the worker is restarting when one fires, it is simply gone. On a NOTIFY-only design that intent sits in `payment_authorized` forever with the money already taken.

So the roles are split. NOTIFY is a doorbell and buys latency; the poll is load-bearing and buys correctness; `SKIP LOCKED` makes it safe when both fire at once, or when two workers race. Deleting the `pg.listen` block would only make the app feel slower. Deleting the poll would lose money to a restart.

NOTIFY has two useful properties anyway. It fires on commit, not on call, so the worker cannot be woken for an intent that rolled back. And identical notifications in one transaction collapse, so ten onramps committing together wake it once.

A real broker, SQS or Pub/Sub or Redis Streams or Kafka, would buy durable delivery, consumer offsets to resume from, retries and a dead-letter queue, fan-out to more than one consumer, and backpressure. Every one of those is a thing this design hand-rolls or does without: the retry cap and backoff live in `claimNext`, the dead-letter queue is `mint_failed` past its cap plus a reconciler check, and there is no fan-out because there is one consumer.

Those hand-rolled parts are ours to get right, and the ceiling is low: one worker, claimed row by row, with no way to resume a consumer at an offset. At this volume that is the right trade. At a volume where minting is the bottleneck, or where more than one consumer needs the same event, the table stops being enough and this is the first thing to replace.

### Scaling the worker needs an advisory lock first

**Chosen:** one worker machine, and no advisory locks anywhere.

The queue is already safe for more than one. `for update skip locked` hands a row to exactly one worker, and idempotency comes from constraints rather than coordination: events are keyed on `(txHash, logIndex)`, and the reserve ledger has a unique index per intent. A duplicate run wastes work instead of corrupting state.

The indexer is the exception, better named now than found later. `catchUp` and `audit` run on their own intervals with no re-entrancy guard, and the in-process `working` flag does not cover them. With a block range to repair, `ingest` deletes and reinserts that range, and two processes interleaving inside that window is the one place rows could briefly drop.

Nothing is wrong today because there is one machine, and because the operation is forward-only and idempotent, so overlapping runs converge. But it converges by property rather than by design. A second worker needs `pg_try_advisory_lock` around the sweep first: take it, skip the pass if another holder has it, and let it release with the session.

### A charge whose outcome never came back

The row is committed before the rail is called, so an onramp can never be charged without one existing. The window is the other way round: the charge succeeds and the process dies before `payment_authorized` commits, leaving a row in `created` with the money taken.

It cannot fire today. The stubbed rail's `charge` is a synchronous function over the instrument and the intent id, so nothing durable happens outside our database. It becomes real the moment that is an HTTP call, and the expiry added for abandoned rows would then discard a payment somebody made.

`charge_attempted_at` is committed before the call, so the two cases are distinguishable: null means the rail was never reached and the row is safe to expire; set means it may have taken money, and it is expired by nothing. The reconciler reports one that has sat unresolved for ten minutes, because the only way to settle it is to ask the provider what it did with that idempotency key.

The marker makes the window visible rather than closing it. **A webhook closes it.** A real provider posts `payment.succeeded` or `payment.failed` out of band, carrying the idempotency key we sent, which is the intent id. The synchronous response becomes an optimisation and the webhook becomes the truth, which is the shape the chain side already has: `mintSync` returns a receipt, and the indexer is what actually settles the intent.

Three things that path needs, none of them surprising. The webhook is untrusted input, so it needs signature verification before it is allowed to move a row. It can arrive before our own request has committed, so the handler has to be able to advance a row it did not create. And it can arrive twice, which the state machine already refuses: `payment_authorized` is not reachable from itself.

### The invariant a chargeback breaks

**Not built, and out of scope: the rail is stubbed, so no chargeback can occur.** Recorded because it is what changes first when a real provider is connected, and because who wears the loss is a contract nobody has signed yet.

Supply is created only by a settled payment, which holds at the moment of minting and is the rule everything else serves. A card payment can be reversed for months afterwards, and a chain transfer cannot be reversed at all. That asymmetry is where a fiat onramp actually loses money:

1. Add money by card, and tokens are minted once the payment authorizes.
2. Send them somewhere else, or redeem them for dollars into another account.
3. Charge the card back.

Somebody is then left with no dollars, no tokens to burn, and a reserve that no longer covers supply. Who that is depends on the provider contract rather than on anything here: a payment processor may carry the loss, or push it back, and 3-D Secure moves it to the issuing bank. The ordering is what makes the loss possible at all, because the irreversible half happens first by design, and the ordering that makes a crash safe is the same ordering that makes a chargeback profitable.

It is detected. A chargeback is a reserve debit with no matching burn, so `under_reserved` fires on the next reconcile and the admin page stops agreeing with itself. That detects, it does not prevent: it reports a loss that already happened.

The token cannot help, which is worth knowing before anyone reaches for it. There is no per-address freeze: `burnAt` is not on Moderato, verified by `BURN_AT_ROLE()` reverting, and `burnBlocked` needs a policy-block mechanism this token does not expose. `pause` exists and is the wrong instrument, since it halts every holder to deal with one card. Timing settles it anyway: a chargeback arrives weeks or months later, by which point the tokens have moved, which is the entire point of the fraud.

The lever an issuer actually holds is the redemption gate. We cannot stop AcmeUSD moving between addresses, and we are the only route back to dollars.

What a real issuer does about it, none of which is here:

- **Hold periods.** New accounts cannot redeem or send for some days, so the reversible window closes before the irreversible step is available. This is the standard answer and it costs the thing users like most about the product.
- **Velocity and amount limits per account age**, rather than the flat $10,000 cap this has.
- **3-D Secure**, which moves chargeback liability to the issuing bank for authenticated payments.
- **Bank rails for large amounts.** The obvious move is to stop taking cards, and it helps less than it looks. A consumer ACH debit can be returned as unauthorised for sixty days, so the window narrows rather than closes. Worse for this design specifically, ACH has no real-time authorization: a card answers in a second and ACH answers in days, so `payment_authorized` would stop meaning the money arrived and start meaning it was asked for. Either the mint waits for settlement, which is the hold period by another name, or it proceeds on a weaker signal than the card gives. Wires are genuinely irreversible, which is why large redemptions tend to go out by wire and why nobody funds an account with one for $25.

  The rail interface already carries both, and `achRail.charge` settles immediately with a comment saying real ACH takes days. That shortcut is fine in a simulation and is exactly the part that would have to become real.
- **Identity, tied to the funding instrument.** `identify()` stubs a KYC result today and is derived from the address, so it classifies rather than verifies.

None of it is reachable while the rail is stubbed. It is written down because the mitigation is a product decision about hold periods, and those are cheaper to make before a provider is connected than after.

### The memo is encrypted, not just tagged

Every treasury movement carries a 32-byte memo that ties it to the ledger row that authorized it. The first version was a plaintext UUID behind an ASCII `acme` prefix. It worked, and it gave away more than it needed to.

The field is 32 bytes and that is the whole budget. An authenticated ciphertext of a small JSON object spends a nonce and a tag before it carries any content, which leaves nothing worth putting in it. So the design encrypts the single field that matters and spends the remaining bytes proving we wrote it.

A memo is now `AES-256(intent id) || truncated HMAC over that ciphertext`. A UUID is exactly one AES block, so it encrypts with no padding and no IV, and stays reversible. The tag makes the memo verifiable before anything decrypts it. Both keys come from one `MEMO_SECRET` through HKDF, because using the same bytes to encrypt and to authenticate weakens both.

This buys two things.

**A memo is unforgeable.** Previously anyone could write something that looked like ours. Now a valid memo is evidence we issued it. Without the tag, any 32 bytes would decrypt to a well-formed UUID and the indexer would have to ask the database about every passing transfer.

**The chain no longer publishes our database ids.** Intent ids appear in API paths and logs. On chain they let anyone who saw one elsewhere tie it to a specific transfer, amount and wallet. Dropping the `acme` prefix also removes the beacon that let an observer filter every ACME redemption by topic.

It buys nothing against replay, and it is worth being exact about that. A memo is public the moment it lands on chain, so anyone can copy one. Encryption stops an outsider authoring a memo; it does not stop them repeating one. What stops a copied memo settling someone else's redemption is the sender check in the burner, which requires the transfer to come from the wallet that owns the intent.

A memo is no longer readable during debugging. `acme index:replay` and the indexer both resolve them with the secret, so the operator path is unaffected, but a block explorer now shows opaque bytes.

### The chain is public. We are not

`/balance` and `/activity` took an `?address=` parameter and answered for whatever it named. Any signed-in user could read any other account. The reasoning written into the code was that balances are public on chain.

That is true of the number and false of the endpoint. The same parameter served activity, which carries counterparties, timing and, until this was fixed, the intent id behind every redemption. Those ids are exactly what the memo encryption exists to hide. We spend a 32-byte budget so an on-chain observer cannot join a transfer to a ledger row, and then the API handed that join to anyone who asked for the address.

The wider point is that a public ledger is hard to read on purpose. Balances are scattered across blocks and addresses are pseudonymous. An endpoint that collects one person's history, labels it in plain English and serves it on request is not republishing public data, it is doing the work that made the data private in practice.

So both endpoints default to the session's own address and refuse any other. Activity returns `kind: 'redemption'` instead of an intent id, which is what the UI actually needed. `/me` no longer returns the users table primary key, which nothing read.

There is no exemption for admins. The admin pages are aggregates, nothing in them reads one person's activity, and a capability nothing uses is one that only ever gets used by mistake. An operator who needs a specific account has the database and the explorer.

The tests are the part worth keeping. Every earlier authorization test asked what happens with no session, which is the easy half. These sign two ordinary accounts in for real and have one try to read the other across every endpoint, then assert what a response may not contain: no intent id, no memo, no payout token, no account last four, no sender address, no user id.

### The wallet opens in a popup, because we ask for one

**Chosen:** `Dialog.popup()` in `wagmi.config.ts`.

Left alone the SDK mounts an iframe on a secure origin, and `wallet.tempo.xyz` answers that frame with `X-Frame-Options: DENY`. Sign-in was a dead button on the deployed site while working locally over plain HTTP, so only production triggered it.

The passkey ceremony runs on `wallet.tempo.xyz` either way, so it is HTTPS whatever serves this app.

### The relay is not a public gateway

**Chosen:** `/rpc` requires a session for everything except two quote methods, and rejects a request whose `Origin` is not ours.

It used to answer anyone. A CORS policy was already in place, and CORS is not access control: it stops a *browser* reading a cross-origin response, and does nothing to curl or to another server. So the endpoint was a free Tempo gateway billed to ACME, with a per-IP rate limit as the only brake.

Two checks now sit in front of it. The session check is the one that holds. The `Origin` check is cheap and spoofable by anything that is not a browser, so it turns away casual reuse rather than a determined caller.

The exception is deliberate. The signed-out page quotes what a first mint costs, so `eth_gasPrice` and `eth_chainId` stay open. Both are cheap to serve and worth nothing to take. Everything with value behind it, `eth_call`, `eth_getLogs` and the broadcast methods, needs a session.

**Rejected: a token minted on page load with a TTL.** It is issued to whoever loads the page, so an abuser takes one and refreshes it on the same schedule the app does. It converts curl into curl twice, and adds a mint, refresh and expiry path to maintain. A passkey session is the same gate with a real barrier behind it.

**Cost:** `APP_ORIGIN` became a list. The app answers on two origins locally, over plain http and TLS, and a single-valued check would have refused one of them. CORS never exposed this because it is not consulted for same-origin requests.

### The wrong wallet is caught twice, not three times

A redemption is identified by a memo, and a memo is public once it lands on chain. So the question is not whether someone can copy one, it is what happens when they do.

The rule is that a redemption settles only if the tokens came from the wallet that quoted it. That address is pinned when the intent is created, not read from the owner's record at settlement, so changing an address later cannot settle an older intent.

The check runs in three places, and they are not redundant.

**At the quote.** The instructions carry `from` alongside `to` and the memo. The client shows which wallet must send and refuses to sign with another. This is the only layer that costs nothing when it fires.

**Before broadcast, in theory.** The relay deserializes the signed transaction, reads the sender out of the envelope, decodes any `transferWithMemo` aimed at AcmeUSD, and refuses if the sender does not own that intent. It has never fired: a wallet is its own EIP-1193 provider for writes, so the transaction never reaches us. The code is correct and unreachable, which is worth knowing before anyone counts it as a control.

**At settlement.** The worker joins the incoming transfer against the pinned address. Anything else is recorded and surfaced, never burned and never paid.

The last one is the security boundary; the first two are there because of what failure costs. A chain transfer cannot be reverted. If the tokens have already left, the only remedy is an operator sending them back by hand, which is slow, manual, and needs a human to decide whether the sender is who they claim. Refusing before broadcast means there is nothing to return.

The relay layer fails open. It is a guard, not a gate: anyone can bypass us and submit straight to a public Tempo node, so a database blip must not block every send. The worker check is what actually holds.

### Unattributed supply is a list, not a number

The admin page splits outstanding supply into customer claims, fee revenue, and tokens waiting to be burned. What is left over is supply held by addresses we have no record of, which happens whenever a user sends AcmeUSD to someone who never signed up.

A total says tokens are held outside our flows. It does not say by whom, how much each, or whether it is one address or fifty. `GET /admin/unattributed` returns the addresses behind the number, with balance, transfer count, and when each was first and last seen.

Empty is the normal answer. Showing it as an empty list rather than a zero matters, because an admin needs to see that it was checked.

### Nothing runs as root

The image carries bun and nginx together so all three process groups share one build, and that image had no `USER`, so every process ran as root. The `server` stage used for compose had dropped privileges correctly; the combined stage added for Fly did not inherit that, and the omission was invisible because everything worked.

Dropping to the `bun` user means nginx cannot bind port 80, so it listens on 8080 and Fly and compose publish onto it. That is the right trade: a privileged port is worth nothing to a static file server that also proxies, and the capability needed to keep it costs more than the port is worth.

nginx writes a pid, temp files and logs, so those directories belong to the user rather than to root, and the pid goes to a path it can actually write.

### Who the holder is comes from the provider, not from a form

There was an onboarding screen after sign-in asking for a name and whether the account was personal or corporate. It has been removed, and the reasoning is worth keeping because it is a product argument rather than a technical one.

Asking is out of order. The user has just proved they control a wallet; being handed a form immediately afterwards reads as a second signup for something they thought they had finished.

Worse, it asks for something that cannot be taken on trust. The account type decides which liability bucket a balance lands in, and a self-declared answer to that is an unverified claim standing in for a verified one. A real ramp never has this problem: the payment provider runs KYC, and the classification arrives as a result, not a question. Asking the holder is asking the one party with a reason to answer strategically.

So the classification arrives with their first settled payment. `PaymentRail.identify` is where a provider's KYC response would land, and it is written once and never overwritten. A later provider disagreeing is a discrepancy for someone to look at, not a silent reclassification that shifts money between buckets.

Until then the honest value is that we do not know. `account_type` is nullable, and the admin page reports those balances as "not yet classified" rather than folding them into a bucket that is merely plausible. They are still fully redeemable, and the reconciler counts them as customer claims: the split says who holds it, not whether we owe it.

The stub derives an identity from the wallet address instead of drawing one at random. That is not laziness about the fake. The classification is applied on a settled payment, so an identity that changed between retries would move a balance from one liability bucket to another for no reason anyone could trace. Deterministic from the address, one wallet is one person, which is the property a real provider has and the one the ledger depends on.

The name is kept for the same reason it is no longer asked for: the admin page reads better with one, and a provider supplies it. Before any payment, an abbreviated address stands in.

### Migrations run before the release, not after

Deploying used to release the new image and then run migrations over it. The gap between those is the length of a rollout, and for that gap the new code is talking to the old schema. It is not hypothetical: a column made nullable in the same commit that started relying on it will answer 500 until the migration lands.

Fly's `release_command` closes it. It runs in a one-off machine from the image being deployed, with the app's secrets, before any of it goes live, and a non-zero exit aborts the deploy with the old release still serving.

It lives in `deploy/fly.toml` rather than in the workflow because no workflow step can run earlier than the deploy it follows. Ordering it differently in CI would not have helped; the constraint is that `flyctl deploy` returns after the release, so anything after it is after the release.

This makes the usual expand-and-contract discipline easier rather than unnecessary. A migration that drops a column the running code still reads will still break the old release during the rollout, so destructive changes still want two deploys: stop reading it, then drop it.

### Stubbed dollars, audited like real money

**Chosen:** a payment stub that accepts only known test numbers, with a reserve ledger keyed one entry per intent by unique index.

The dollars are simulated. The bookkeeping is not. Reserve coverage reconciles against on-chain supply.

The stub refuses unknown card numbers outright. It cannot be mistaken for, or repurposed as, something that takes real credentials.

### Tests never touch production

**Chosen:** a disposable database, enforced by a guard, and real Postgres in CI.

SQLite was considered and rejected for two reasons.

It has no arbitrary-precision numeric. `numeric(78,0)` would degrade to TEXT. Every balance and liabilities query is pure aggregation, so all of it would move into application code.

It also has no row-level locking. The test asserting that two workers racing produce exactly one mint would **pass vacuously**, because SQLite serialises everything anyway. A green test that verifies nothing is worse than no test.

CI runs a Postgres service container instead. That is six lines of YAML.

### Deployment facts live in env, not a table

**Chosen:** `acme token:create` and `acme token:bootstrap` print the values to set. Services read them from env.

There was a `config` table holding the token address, its first block and the issuer address. It solved a real ordering problem: compose validates every service's env interpolation, so requiring `ACME_USD_ADDRESS` deadlocked the setup command against the services that need its output.

The table was still wrong. Production never reads it back. An operator runs the setup once and pastes the output into deployment secrets, so the table only ever served local convenience while coupling setup to a service it does not need.

Two of its five rows were also dead. `admin_address` and `fee_payer_address` were written by bootstrap and read by nothing, since anyone holding the key can derive the address.

The argument that kept it longest was the frontend. In env, a new token address would need a rebuild, because Vite inlines env at build time. That turned out to be solved anyway: the SPA fetches `/config` at runtime, and that route can read env as easily as a table.

It takes a manual step. `token:create` prints `ACME_USD_ADDRESS` and `ACME_USD_FROM_BLOCK`, `bootstrap` prints `ISSUER_ADDRESS`, and someone sets them. That is the normal shape of a deploy, and it makes the values visible rather than hidden in a row.

### Secrets live in GitHub, Fly holds a replica

The alternative was setting them once with `flyctl secrets set` and treating Fly as the store. That reads as safer, because the keys then exist in one place that CI never sees.

It was rejected for a reason that only shows up later: nothing then records what the deployment is supposed to have. A secret set by hand eighteen months ago is invisible, and the first time anyone notices it is missing is when the worker cannot mint. The workflow now fails before releasing if any required secret is absent, which is only possible because it knows the full list.

GitHub holds `ISSUER_PRIVATE_KEY`, the one key that can create supply. Repository admin is therefore equivalent to treasury access. A release is the only path from a stored secret to a running process that can sign, and the deploy job's environment is where a reviewer list would gate that. None is set: the gate is `check` and `docker`, not a human, so any green merge releases.

Three details in the implementation matter more than they look.

`--stage` writes the values without cutting a release. Without it, every deploy restarts the machines twice, once when the secrets change and once for the new image, and the window between the two runs the new secrets against the old code.

Secrets go in over stdin, with `secrets import`, not as arguments to `secrets set`. The shell expands an argument before exec, so the real key would sit in `flyctl`'s argv and be readable from the runner's process list. Stdin is not.

No secret is interpolated into a step body. GitHub echoes the script as written, so `DATABASE_URL=$DATABASE_URL` is what appears in the log; writing `${{ secrets.DATABASE_URL }}` there would put the value in that echo instead. GitHub also masks registered secrets in logs, but masking is the backstop, not the mechanism: it only covers values it recognises verbatim, so anything transformed on the way through would pass it.

### Fly: one app, one origin

**Chosen:** a single Fly app with three process groups, and Postgres as a separate app we operate.

Giving each service its own `fly.dev` hostname would break sign-in. **`fly.dev` is on the Public Suffix List**, so `acme-api.fly.dev` and `acme-web.fly.dev` are different *sites*, not sibling subdomains. The session cookie is `SameSite=Lax` and the SDK does not expose that attribute, so the browser would refuse to send it and every user would look permanently signed out, with no error to explain it.

Serving both under one hostname removes that, and removes CORS with it. nginx serves the SPA and proxies `/api` to the api process over private networking. Only `web` gets a public service block. The worker gets none at all, which matches it holding the only key that can mint.

Separate hostnames remain possible on a custom domain, where `app.acme.com` and `api.acme.com` share a registrable domain and are therefore the same site.

### Postgres stays a container we own

**Chosen:** the `postgres:18-alpine` image on a Fly Machine with a volume.

Fly Managed Postgres would hand the database to Fly, which fails the same requirement Cloudflare's D1 and Hyperdrive failed: all dependencies containerized in an isolated runtime. Fly's unmanaged Postgres is, in their words, "a Fly app with flyctl sugar on top", so it keeps the property.

Backups, failover and upgrades are ours, and Fly say plainly they cannot support unmanaged Postgres. For this project that is the right trade, because the requirement is explicit. For a production issuer I would question the requirement rather than self-operate the database that records who owns the money.

### Migrations say what they do

**Chosen:** descriptive migration names, for example `0000_create_initial_tables.sql`.

Drizzle generates names like `0000_bent_vance_astro`, which tell a reader nothing. Drizzle tracks applied migrations by the hash of the SQL, not the filename, so existing migrations can be renamed safely by editing the file and its `tag` in `meta/_journal.json`. Verified: the applied count stayed at 7 across the rename.

### Strictness: compiler over convention

**Chosen:** `strict` plus `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes` and `noImplicitReturns`. Explicit return types on every exported function. Biome enforcing braces, import order and unused imports.

`noUncheckedIndexedAccess` immediately found a real defect in the money parser. That is the argument for it.

Explicit return types apply to exported functions, where they stabilise the API surface. Biome's `useExplicitType` also demands annotations on ordinary locals, which is noise, not safety, so it is not enabled.

Single-row reads use `db.query.<table>.findFirst` rather than `select().limit(1)`. Same SQL, but the result is `T | undefined` instead of an array to index into.

## Operating it

### Getting testnet tokens

```bash
acme admin:airdrop                 # fund admin, issuer and feePayer
acme admin:airdrop 0xabc… 0xdef…   # fund specific addresses
acme admin:airdrop --balances      # show balances, request nothing
docker compose run --rm cli admin:airdrop  # same, containerized
```

It requests pathUSD, AlphaUSD, BetaUSD and ThetaUSD, not AcmeUSD. Only our own keys need them, to pay their own fees and stock the fee pools. End users never call this. They receive AcmeUSD from an onramp and pay fees in it.

### Deploying

`deploy/fly.toml` runs `web`, `api` and `worker` as process groups of one app, so everything shares an origin. `deploy/fly.postgres.toml` runs Postgres as a separate app we operate, with a volume and no public port.

`APP_ORIGIN` is the value most worth getting right. It pins the SIWE domain and decides the cookie `Secure` flag, and the SDK ignores forwarded headers when it is set. Leave it at the localhost default on an HTTPS deployment and the session cookie ships without `Secure`, silently.

### Operator sequence

```bash
acme admin:keys      # generate admin, issuer and feePayer
acme admin:airdrop   # fund all three with pathUSD
acme token:create    # create AcmeUSD, prints ACME_USD_ADDRESS and FROM_BLOCK
acme token:bootstrap # grant roles, seed fee pools, prints ISSUER_ADDRESS
```

Run any of them in a container with `docker compose run --rm cli <command>`.

`token:create` is separate from `bootstrap` on purpose. Creating a stablecoin should not happen as a side effect of starting the stack.

Each command prints the env it produces. Nothing is written to the database, because production reads these from deployment secrets.

### Rebuilding indexed state

```bash
acme index:replay --check          # compare indexed supply against the chain
acme index:replay                  # re-index from the token's creation block
acme index:replay --from A --to B  # a range
acme index:replay --reset          # drop derived state, rebuild from chain
acme admin:reconcile               # seven checks, non-zero exit on a critical finding
```

Indexed state is derived. The chain is the source of truth. Replaying a range already covered changes nothing, because rows are keyed on `(txHash, logIndex)`.

## Verified platform facts

Confirmed against the live chain and installed packages, not only documentation.

- Moderato is live. `eth_chainId` returns `0xa5bf`, which is 42431.
- Tempo ships inside viem and wagmi. The standalone `tempo.ts` package now provides only server helpers.
- viem pins `hardfork: 't5'` while the chain is past T11. This causes no problem. Transaction type `0x76` is accepted.
- Passkey accounts are native EOAs, not contract wallets. The address is `keccak(pubKeyX, pubKeyY)` and costs nothing to create.
- The TIP-20 factory grants `DEFAULT_ADMIN_ROLE` to the creator but not `ISSUER_ROLE`. Mint and burn need it granted explicitly.
- `currency` is immutable and must be `USD` for a token to pay fees.
- Faucet: `tempo_fundAddress` RPC, 1M each of pathUSD, AlphaUSD, BetaUSD and ThetaUSD.
