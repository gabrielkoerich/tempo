# AcmeUSD

Stablecoin issuer on Tempo.

## The invariant

**No unbacked coins.** Supply is created only by a settled onramp, burned only by a settled redemption. Money before tokens on the way in, tokens before money on the way out. If a change reorders those, it is wrong.

A database transaction and a chain transaction cannot commit together, so every transition commits *before* the side effect it authorizes. States are declared in [`packages/shared/src/intents.ts`](packages/shared/src/intents.ts). Add a state there, not with an `if`.

## Keys

The api holds no key and must keep holding none. It warns at boot if one arrives. Only the worker gets `ISSUER_PRIVATE_KEY`. `ADMIN_PRIVATE_KEY` reaches no server at all.

## The worker

Postgres is the queue. `claimNext` takes a row with `FOR UPDATE ... SKIP LOCKED`, so two workers cannot take the same one.

`LISTEN/NOTIFY` is a doorbell, not the queue. A notification is not durable, not acknowledged, never redelivered, and dies with its connection. The 3 second poll behind it is load-bearing: delete the `pg.listen` and the app feels slow, delete the poll and a restart loses an intent sitting in `payment_authorized` with the money already taken.

NOTIFY fires on commit, so the worker is never woken for a rolled-back intent, and identical notifications in one transaction collapse.

`publishChange` is the same mechanism pointed at the browser: the worker notifies, the api fans out over SSE, the client refetches. The signal names what changed and never carries the data, so nothing on the wire needs authorizing and a lost one costs latency, not correctness.

One worker only. `SKIP LOCKED` makes a second safe for the queue, but `catchUp` and `audit` have no cross-process guard.

## Commands

```bash
bun run check         # lint, types, tests. The gate CI runs
bun run fix           # biome, applies fixes
bun run acme --help   # operator CLI
```

Tests need `TEST_DATABASE_URL` pointing at `acme_test`. They refuse to run against the live database, because the integration tests insert intents a running worker would mint for real.

## Rules

- No dynamic imports. `import` at the top, never `await import()` or `require()`.
- Never edit a migration that has been applied. Drizzle keys them by SQL hash, so it runs again.
- Refactoring needs tests first. Extract the function, test it, then change it.
- Verify a doc claim against the code before writing it. Most errors here were docs describing code that had moved.
- `master` is protected: pull request, `check` and `docker` green, then merge deploys.

## Docs

| file | holds |
|---|---|
| [README.md](README.md) | what it is, how to run it locally |
| [docs/DESIGN.md](docs/DESIGN.md) | why it is built this way, and what each choice cost |
| [docs/DEPLOY.md](docs/DEPLOY.md) | releasing and operating it |
| [docs/PLAN.md](docs/PLAN.md) | the build log, what is done and what is not |

One idea lives in one file. If it is already written somewhere, link it.

## Writing

Write for an experienced developer. Do not hand-hold, do not explain what they already know.

- Say it once. If an idea is in the document, link it, do not restate it in other words.
- One line per decision: what it is, why, what it cost.
- Name the rejected alternative. A decision without one is an assertion.
- No throat-clearing ("worth noting", "not arbitrary") and no aphorisms closing a paragraph.
- Short sentences, active voice, one idea per word. Tables for reference, prose for reasoning.
- Verify every claim against the code before writing it. A doc that contradicts the code is worse than none.

Same rules in chat: lead with the answer and stop. No recap of what was just done.

## Commits

Subject line only, no body. Reasoning goes in the docs. Do not add Claude as co-author or add any trailer.

## Comments

One line, no trailing dot, commas not semicolons. Only when the *why* is non-obvious. Never restate what the code does. If the code is unclear, fix the code.
