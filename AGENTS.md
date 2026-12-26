# DiffBadger

Self-hosted advisory pull request reviewer for GitHub and Azure DevOps. Read `README.md` before making changes, and `DIFFBADGER.md` for the rules reviews check.

- Use Node 22.18 or later and `npm ci`.
- Before finishing, run `npm run typecheck`, `npm test` and `npm run build`. For console changes, also run `npm run e2e` after the build.
- Run `npm run format` on changed code.
- Develop and test against the fake hosts and models in `tests/fakes`. Never put real credentials in fixtures.
- Never execute code from a pull request under review, and never post to a real host without approval.
- Branch from `main`. Product code goes in `src`, tests in `tests` and runtime data in `volatile` (gitignored).
