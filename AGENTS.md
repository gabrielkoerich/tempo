# AcmeUSD

Stablecoin issuer on Tempo. Global rules live in `~/.claude/CLAUDE.md`; this file holds what is specific to this repo.

## The invariant

**No unbacked coins.** Supply is created only by a settled onramp, burned only by a settled redemption. Money before tokens on the way in, tokens before money on the way out. If a change reorders those, it is wrong.

A database transaction and a chain transaction cannot commit together, so every transition commits *before* the side effect it authorizes. States are declared in `packages/shared/src/intents.ts`. Add a state there, not with an `if`.

## Keys

The api holds no key and must keep holding none. It warns at boot if one arrives. Only the worker gets `ISSUER_PRIVATE_KEY`. `ADMIN_PRIVATE_KEY` reaches no server at all.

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
| `README.md` | what it is, how to run it locally |
| `docs/DESIGN.md` | why it is built this way, and what each choice cost |
| `docs/DEPLOY.md` | releasing and operating it |
| `docs/PLAN.md` | the build log, what is done and what is not |

One idea lives in one file. If it is already written somewhere, link it.
