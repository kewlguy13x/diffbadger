# Contributing to DiffBadger

Documentation fixes, bug reports, feature requests, and code changes are welcome. Please follow the [code of conduct](CODE_OF_CONDUCT.md).

## Report a bug or suggest a feature

For a suspected vulnerability, follow the [security policy](SECURITY.md) and keep the details private.

For other problems, [search existing issues](https://github.com/kewlguy13x/diffbadger/issues) first. If you find a match, add any new details there. Otherwise, [open an issue](https://github.com/kewlguy13x/diffbadger/issues/new/choose).

- For a **bug report**, include your DiffBadger version, the steps to reproduce the problem, what you expected, and what happened. For review problems, mention the code host and whether you use polling or webhooks.
- For a **feature request**, describe what you're trying to do, where you get stuck, and how the change would help.

Remove credentials, private code, and identifying repository details from examples, logs, and screenshots.

## Make a change

Branch from `main`. For code changes, use Node.js 22.18 or later and run `npm ci`.

- Put product code in `src/`, tests in `tests/`, and local runtime data in `volatile/`.
- Node runs TypeScript directly. Include `.ts` on local imports and avoid syntax that requires compilation, such as `enum`.
- Develop and test with the [fake hosts and models](tests/fakes). Never put real credentials in fixtures or execute code from a pull request under review. Get approval before posting to a real host.
- Add a test for each behavior change. Update the [README](README.md) when the change affects users. See the [project review rules](DIFFBADGER.md) for examples.

## Check your work

Format changed code and run the checks before opening a pull request.

```sh
npm run format
npm run typecheck
npm test
npm run build
```

For console changes, install Chromium with `npx playwright install chromium` and run `npm run e2e` after the build.

Open a pull request against `main`. Explain what changed, why, and how you tested it. Link any related issue.
