# Review instructions for DiffBadger

DiffBadger reviews its own pull requests. It is a self-hosted, advisory pull request reviewer for GitHub and Azure DevOps: a Fastify server with a SQLite store (`src/server`), a React console (`src/frontend`) and rules shared by both (`src/shared`). It holds API keys and host credentials for its owner and posts to their repositories, so mistakes in auth, secrets and publishing matter most.

## Project rules to check
- Node runs the TypeScript directly with type stripping (`erasableSyntaxOnly`): no `enum`, `namespace`, parameter properties or `import x = require()`. Local imports end in `.ts`.
- Behavior changes come with tests in `tests/` that run against the fakes. Fixtures hold no real credentials.
- A change to user-visible behavior updates `README.md`.
- No em dashes or en dashes in any text: code comments, UI copy, docs, commit messages.

## Skip
- Formatting. Prettier handles it.
- `package-lock.json`, `dist/` and anything under `volatile/`.
- Naming preferences and small refactors that do not change behavior.

## Paths `src/server/**`

### Secrets and sign-in
- API keys, GitHub App private keys, Azure tokens and webhook secrets are sealed at rest (`secrets.ts`). Flag any change that logs one, returns it from an API route, puts it in the snapshot, an error message or a toast, or stores it unsealed. Only a key's last four characters may ever leave the server.
- Every `/api/*` route needs a signed-in session except `/api/session`, `/api/setup` and `/api/login`, and every non-GET `/api/*` request needs the `x-diffbadger` header (the CSRF guard). The check in `app.ts` goes by the route Fastify matched, never the raw URL. Webhooks live outside `/api` and verify their own signatures. Flag a change that widens the public list, skips either check, or moves a state-changing action onto a GET.
- Sign-in is paced, not locked: 10 attempts a minute per address plus a global brake. A browser that signed in before has a signed device cookie: its own limit and no brake, but never a session. The client address comes from `X-Forwarded-For` only for proxies named in `DIFFBADGER_TRUSTED_PROXY`. Flag anything that trusts forwarded headers otherwise.
- A webhook must match the repository it is addressed to. Flag handlers that act on the event's repository without checking it against the stored one.

### Never run or trust pull request content
- DiffBadger never checks out, builds or executes pull request code. Flag anything that would.
- Diff text, file contents, commit messages and pull request descriptions go to the model as data. Flag changes that move them into the instruction part of the prompt or let them change settings.
- Text DiffBadger posts back must stay escaped (`escapeMd` in `review.ts`), so a crafted file name or model answer cannot inject links, images or mentions.

## Paths `src/server/{service,polling,commands,gates,db}.ts`

### Polling and job state
- Polling cursors make each comment command act once and never act on commands written before a repository was watched. Flag changes that could replay old commands, skip new ones, or lose the cursor on a failed check.
- Checks for one repository never overlap. After every `await` in a check, the repository may have been removed: writes go through the `gone()` and `save()` guards. Flag writes after an await that skip them.
- A failed review must leave the pull request reviewable again (no `lastReviewedHead` set for a review that did not post).

## Paths `src/server/{prices,models,routing,analysis,service}.ts` `src/shared/**` `src/frontend/**`

### Costs and models
- No model names or prices in the code. Model lists come from each provider and prices from the public price list. Flag hard-coded model IDs, prices or fallbacks, outside tests and fakes.
- An unknown cost is `null` and shown as unknown, never as zero.

## Paths `src/server/db.ts`

### Database
- `SCHEMA` in `db.ts` is append-only. Each entry is one `user_version`. Flag edits to an existing entry, or a schema change without a new entry and a test in `tests/db.test.ts`.

## Paths `src/server/hosts/**` `src/server/gates.ts`
Compare with `src/server/hosts/github.ts` `src/server/hosts/azure.ts` `src/server/hosts/types.ts`

### Host adapters
- Compare ignored files, rename handling, pagination and force pushes across hosts. Require a specific difference in the results for the same input.
- GitHub and Azure DevOps adapters must page through every list they read and keep within rate limits. Flag a list call that reads only the first page.
- A change to the `HostClient` interface needs both adapters and both fakes (`tests/fakes`) updated.

## Paths `src/frontend/**`
- Console layouts must fit 1280, 1050, 900 and 390 px wide (the browser test checks this). Flag fixed widths or tables that would overflow a card.
- Check stale responses, edits during saves and failure recovery before reporting a UI defect.

## Paths `tests/**`
- Check that assertions distinguish the regression from correct behavior. Prefer a focused case against the fake host.

## Paths `.github/workflows/**`
- Verify trigger scope, cancellation, least privilege and that skipped checks cannot hide failed or required work.
