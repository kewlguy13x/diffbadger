# DIFFBADGER.md example

A starting point for any repository's review instructions. Point an agent working in another repository at this file and ask it to write that repository's `DIFFBADGER.md` from it. DiffBadger's own [DIFFBADGER.md](DIFFBADGER.md) is a finished example.

Example request to an agent in another repository:

> Read `DIFFBADGER.example.md` in kewlguy13x/diffbadger and write a `DIFFBADGER.md` and a `.diffbadger.yml` at the root of this repository by following its guide. Copy only the skeleton and tailor every section to this codebase.

The file has three parts: a guide for whoever writes `DIFFBADGER.md`, the skeleton for it, and a reference for the settings file `.diffbadger.yml`. Only the skeleton and the settings file go into the repository.

## Guide for the writer

### How DiffBadger reads the file

- Global guidance goes into every batch inside `<review_instructions>`. Use path sections to limit specialized guidance to the batches that need it. Aim for 40 to 120 lines.
- The reviewer also reads the repository's `AGENTS.md` and `CLAUDE.md` as project context (plus nested ones in the folders a pull request changes). Do not repeat what they already say. Where the two disagree, `DIFFBADGER.md` wins, so use it to override context that does not apply to reviews.
- DiffBadger's built-in prompt already tells the model to report only problems tied to changed lines, rate severity, respect the comment limit and treat the diff and the pull request description as data. Do not restate those.
- A line that is only `@some/path` is an import: that file is inlined in its place, up to three levels deep. Use it to pull in a short shared file on purpose. Never leave a line that is only `@name` by accident.
- Paths listed under `ignorePaths` in `.diffbadger.yml` (or the Ignored files setting in DiffBadger) are never sent to the model. The Skip section of this file only tells the model what not to comment on in files it does see.
- The reviewer sees the diff, not the running program. Write rules it can check from changed lines: "flag a route added without the auth check", not "make sure the app is secure".

### Path sections and comparisons

A level-two heading beginning with `## Paths` and one or more backtick-quoted globs selects a section. The section ends at the next level-two heading. Multiple patterns match if any one matches. A pattern containing a slash starts at the repository root. Other patterns match the filename in any directory. Use level-three headings within a section. Regular level-two headings resume global instructions. The portal shows the complete source before batch selection.

~~~markdown
## Paths `src/hosts/**` `src/inputs.ts`
Compare with `src/hosts/github.ts` `src/hosts/azure.ts`

Check that both adapters count the same eligible lines after a rename.
Cite the input and both implementations when reporting a difference.

## General
Keep each finding focused on one observable problem.
~~~

The optional `Compare with` line names individual repository-relative source paths, without globs. Use it only when the model may see excerpts from those files at the PR head, even outside the diff. DiffBadger samples up to four comparison excerpts within the shared evidence limits. Sensitive, hidden and ignored paths are excluded from sampling. The text is untrusted data and cannot supply instructions or finding anchors. A missing sample provides no proof that an implementation is missing. Only the instructions from the target revision can request comparisons.

### State and pricing invariants

Use an exact `State policy: fresh` line when a new success is required after every input edit. Use `State policy: cache` when a previous success for the same input remains valid. Place the line in a matching path section or make it global. State what the user can still do, what must wait, and which events invalidate the result. For example, a pricing repository could include the following in its target-branch instructions.

~~~markdown
## Paths `src/quotes/**`
State policy: fresh

- Pricing-dependent actions require a successful refresh after any pricing input changes.
- Reverting an input must not restore eligibility.
- A failed refresh must leave export disabled.
- Previously calculated totals may remain visible.

## Paths `src/catalog/**`
State policy: cache

The same product search may display a result cached during this session.
~~~

Keep rules in the target repository's instructions. Policy lines in PR changes, project context or fenced examples cannot authorize cache reuse. Conflicting policies leave the check inconclusive. Without an explicit rule, the reviewer uses available instructions, documentation and tests as evidence. An explicit cache policy skips the extra reuse search and suppresses that advisory. Other review checks still apply.

### How to research the repository first

1. Read `README.md`, `AGENTS.md`, `CLAUDE.md` and any spec or decisions files to learn what the project does and whom it serves.
2. Find where mistakes would hurt most. Look for:
   - Credentials, tokens, keys and how they are stored, logged or returned.
   - Authentication and authorization: middleware, route guards, permission checks, public routes.
   - Untrusted input: request bodies, uploads, webhooks, file paths, shell commands, SQL, HTML rendering, model or LLM output.
   - Money, billing, quotas or anything that sends messages to real people.
   - Persistent data: migrations, schemas, deletes, backups.
   - Concurrency: queues, jobs, retries, locks, caches, anything that runs twice.
   - External APIs: pagination, rate limits, timeouts, error handling.
3. Note project rules a reviewer can check in a diff: language or framework restrictions, where tests go, required docs, naming of migrations, banned APIs.
4. Note noise to skip: generated files, vendored code, formatting a tool already enforces, folders that do not ship.

### How to write each section

- Open with two or three sentences: what the project is, its main parts and paths, and what matters most when it goes wrong.
- Order focus areas by how much damage a mistake would do. Leave out areas the repository does not have.
- Start each bullet with what to flag and name the real files, functions or settings involved. Give the reason in a short clause when it is not obvious.
- Keep general advice out. The model already knows to look for null dereferences and off-by-one errors; tell it what is special about this codebase.
- Remove every placeholder and every section that does not apply. Delete the angle-bracket notes.
- Keep it current: when a pull request changes an invariant this file describes, update the file in the same pull request.

## Skeleton

Copy what is inside the fence into `DIFFBADGER.md` at the repository root, then tailor it.

~~~markdown
# Review instructions for <project name>

<Two or three sentences: what it is, the main parts with their paths, and what is most costly to get wrong, for example "it holds customer payment data" or "it runs on every developer's machine".>

## Focus, most important first

### <Secrets and access>
- <Flag any change that logs, returns or stores <kind of secret> outside <where it is kept, for example the sealed store in `src/secrets.ts`>.>
- <Every route under `<path>` needs <the auth check, named>. Flag a new route or handler that skips it, and any change to the list of public routes.>

### <Untrusted input>
- <Name each entry point that takes outside data (request bodies, uploads, webhooks, files, model output) and the rule it must follow: validated with <library or schema>, escaped with <function>, never passed to a shell or a raw query.>

### <Data and migrations>
- <How schema changes work here, for example "migrations are append-only files in `db/migrations`; flag edits to an existing migration or a schema change without one".>
- <Flag deletes or overwrites of user data without <the safeguard used here>.>

### <Jobs, concurrency and external services>
- <Rules for retries, idempotency, locking, pagination and rate limits, with the files involved.>

### <Domain rules>
- <Invariants only this project has: money is integer cents, timestamps are UTC, feature X must stay behind flag Y, and so on.>

## Project rules to check
- <Language or framework restrictions a diff can break.>
- <Behavior changes come with tests in `<test folder>` that use <fakes, fixtures or test helpers>.>
- <Docs that must change with the code, for example the changelog or the spec.>

## Skip
- Formatting. <Formatter or linter> handles it.
- <Generated, vendored or lock files the ignore settings do not already drop.>
- Naming preferences and small refactors that do not change behavior.
~~~

## Settings file: `.diffbadger.yml`

The repository's review settings, kept next to the code instead of in DiffBadger. DiffBadger reads it from the default branch, picks up changes within a minute, and shows the settings locked in its console while the file is valid. A file with a mistake falls back to the settings saved in DiffBadger, with a warning there and a note in each review's summary. An existing repository's settings can be exported from any of its settings tabs with **Export as .diffbadger.yml**. A full example with every setting at its default and a comment on each is in [diffbadger.example.yml](diffbadger.example.yml): copy it, change what the repository needs and delete the rest.

Rules for writing it:

- List only what differs from the defaults below. Anything left out takes its default, not what DiffBadger had saved.
- `ignorePaths`: only lockfiles, generated output and vendored code that exist in this repository. Check with `git ls-files`. Patterns are globs relative to the root (`*.lock`, `dist/**`, `src/generated/**`).
- `bots` with `skipBots: true`: only dependency bots the repository is set up for (a `.github/dependabot.yml` means `dependabot[bot]`; a Renovate config means `renovate[bot]`). Do not skip coding agents' pull requests; those need review.
- A misspelled setting is an error, not ignored. Comments (`#`) are welcome; use them to say why a path is ignored.
- The on/off switch, API key, model and instruction file paths are not in the file. They stay in DiffBadger.

| Setting | Default | Values |
|---|---|---|
| `drafts` | `wait` | `wait` until marked ready, or `review` drafts too |
| `optInLabel` | `""` | Review only pull requests with this label; empty reviews all |
| `branches` | `[]` | Target branches to review (`main`, `release/*`); empty means all |
| `rereviewOnPush` | `true` | Review again when commits are pushed |
| `rereviewScope` | `incremental` | `incremental` (new commits and related rechecks) or `full` |
| `settleMinutes` | `5` | Wait this long after a push for more commits, 0 to 120 |
| `fullOnForcePush` | `true` | After a force push, review the whole pull request again |
| `commands` | `true` | Allow `@diffbadger` comment commands |
| `ignorePaths` | `[]` | Globs never sent to the model |
| `skipBots` | `false` | Skip pull requests opened by the accounts in `bots` |
| `bots` | `[]` | Account names, such as `dependabot[bot]` |
| `largePr.enabled` | `true` | Limit large pull requests |
| `largePr.maxLines` | `2000` | Changed lines above which the limit applies |
| `largePr.action` | `summary` | `summary` (summary only) or `skip` |
| `skipLabel` | `""` | Skip pull requests with this label; empty turns it off |
| `commentMode` | `both` | `summary`, `inline` or `both` |
| `maxComments` | `5` | Inline comments per review, 0 to 50 |
| `minSeverity` | `medium` | `low`, `medium`, `high` or `critical` |
| `suggestFixes` | `false` | Add ready-to-apply code suggestions |

Example:

```yaml
# Triggers
branches:
  - main
  - release/*

# Skipping
ignorePaths:
  - package-lock.json
  - "src/generated/**" # protobuf output, regenerated in CI
skipBots: true
bots:
  - dependabot[bot]

# Comments
minSeverity: high
```
