# Contributing to DiffBadger

DiffBadger is actively evolving, and I'm open to new features, integrations, and ideas that make code reviews better. If you've ever wished DiffBadger could do something it can't, [I'd love to hear about it](https://github.com/kewlguy13x/diffbadger/issues/new?template=feature_request.yml).

## Where to start

For a suspected vulnerability, follow the [security policy](SECURITY.md) and keep the details private.

Before you start, search [issues](https://github.com/kewlguy13x/diffbadger/issues?q=is%3Aissue) and [pull requests](https://github.com/kewlguy13x/diffbadger/pulls?q=is%3Apr) for the same problem or idea. If someone is already working on it, share any new details or test results there.

For a small feature, bug fix, performance improvement, or documentation update, feel free to open a pull request right away.

For larger changes, like adding a code host or changing how reviews get published, please open an issue first so we can agree on the direction before you invest significant time.

I appreciate every contribution. I can't guarantee a review or a merge, but a focused pull request with a clear example makes it easier for me to evaluate your change.

Please follow the [code of conduct](CODE_OF_CONDUCT.md).

## Report a bug or suggest a feature

If your bug or idea hasn't come up yet, [open an issue](https://github.com/kewlguy13x/diffbadger/issues/new/choose).

- For a **bug report**, include your DiffBadger version, the steps to reproduce the problem, what you expected, and what happened. For review problems, mention the code host and whether you use polling or webhooks.
- For a **feature request**, describe how you work today and what you'd like DiffBadger to do. A short example is enough to start a conversation.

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

## Open a pull request

Target `main` and keep the pull request focused on one problem or feature. Include the tests and docs that go with it. Save unrelated cleanup for another pull request.

Link any related issue and explain why you chose this approach. Include evidence that the change works. Describe what you tried, what you expected, and what you observed. Mention anything you couldn't verify.

Here's an example of a useful verification note.

> I pushed a second commit to a pull request on the fake GitHub host. DiffBadger updated the existing summary. I checked the comment ID and it stayed the same.

For visible changes to the console, attach **before and after screenshots** to the pull request. Show the same view at the same window size using fake data. For a new screen, show where the user started before the change and how they reach the new screen afterward.
