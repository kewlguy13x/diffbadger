# DiffBadger

![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?style=flat&logo=typescript&logoColor=white)
[![License: Apache 2.0 with Commons Clause](https://img.shields.io/badge/License-Apache_2.0_with_Commons_Clause-blue.svg)](LICENSE)

DiffBadger is a self-hosted AI code reviewer for **GitHub** and **Azure DevOps**. Open a pull request and it summarizes the change, flags potential bugs, and points out missing tests. Push a fix and it updates the same summary so you can see what's left.

Your team decides what to merge. DiffBadger never approves, blocks, or merges a pull request.

[See a sample review](docs/guide.md#read-a-review) · [Set up with an agent](#set-up-with-an-agent) · [Set up by hand](#set-up-by-hand) · [Contribute](#contributing)

## Prerequisites

- **To start the console**, you'll need a Linux machine with Git, Docker, and Docker Compose. Docker handles Node.js and npm for you.
- **To review code**, you'll need permission to connect a repository and an API key from Anthropic, OpenAI, or an OpenAI-compatible provider.

**What does the AI provider see?** The changes and, when useful, short excerpts from related files outside the diff.

**What does it cost?** That depends on the model and how much code you review. DiffBadger tracks costs but doesn't cap them. Set a spending limit with your provider.

## Installation

Choose either path below. Both use **polling**, which checks for changes once a minute. You don't need a public URL.

### Set up with an agent

Copy this prompt into Claude Code, Codex, or another coding agent with terminal access on your machine. You'll handle sign-in and approvals in your browser.

```text
Set up DiffBadger on this machine. Check Git, Docker, and Docker Compose.
Ask before installing missing tools or changing an existing installation.

Use my DiffBadger checkout if I have one. Otherwise clone
https://github.com/kewlguy13x/diffbadger.git into a new folder.
Read the README. For a fresh install, copy .env.example to .env and set
DIFFBADGER_WEBHOOKS=off. Keep the console on 127.0.0.1:3000. Preserve
existing settings and data.

Run docker compose up -d --build --wait. Check that the console loads and
/healthz returns {"ok":true}. Give me the URL and the command to retrieve
the setup code myself. Never display or request secrets in chat.

Ask whether I use GitHub or Azure DevOps. Walk me through signing in,
adding an API key, connecting my host, and choosing a model. Start with
one private repository. Explain what the provider receives and what costs
money. Help me turn on Shadow mode before I add the repository. Show me how
to run a review and find it in Activity. Leave credentials, approvals, and
paid actions to me.
```

### Set up by hand

For a new install, open a terminal on the machine where you'll use the console.

```sh
git clone https://github.com/kewlguy13x/diffbadger.git &&
cd diffbadger &&
cp -i .env.example .env
```

In `.env`, set `DIFFBADGER_WEBHOOKS=off`. Leave the other settings as they are.

Start DiffBadger and wait for the container to report **Healthy**.

```sh
docker compose up -d --build --wait
```

## Usage

### Sign in for the first time

After [installation](#installation), get the setup code from your own terminal in the `diffbadger` folder. Keep it private.

```sh
docker compose logs app | grep "First run" | tail -n 1
```

Open [http://127.0.0.1:3000](http://127.0.0.1:3000) on that machine. Enter the code, choose an admin password of at least 10 characters, and select **Finish setup**. If you restart DiffBadger before finishing, run the command again for a fresh code.

### Get your first review

Use the **Get started** checklist on the Home page. The [illustrated guide](docs/guide.md#set-up) shows each screen.

1. **Add API key.** Choose your AI provider, enter the key, and select **Test and add**.
2. **Connect.** Choose **Connect GitHub** or **Connect Azure DevOps**. See [which permissions you need](#connect-a-code-host).
3. **Add repository.** Pick a private repository and a model. For a [public repository](#public-repositories), set an opt-in label first. Turn on **Shadow mode** before confirming. Reviews stay in the console and still use your API key.
4. **Review a pull request.** Pick a small open pull request to review now. Otherwise, DiffBadger waits for the next push on existing pull requests and reviews new ones automatically.

Open **Activity** to read the [summary and comments](docs/guide.md#read-a-review). When you're ready to share future reviews with your team, turn off **Shadow mode** on the **Reviewer** tab.

**No review yet?** Paste the pull request link into the console's search box to [see why it's waiting or was skipped](docs/guide.md#when-a-review-does-not-show-up).

### Public repositories

By default, anyone who opens a pull request can trigger a review at your expense. Before adding a public repository, put `optInLabel: ai-review` in [`.diffbadger.yml`](diffbadger.example.yml) on its default branch.

On GitHub, DiffBadger can **review your pull requests automatically** and wait for your approval on everyone else's. To use this setup, replace `octocat` with your GitHub username.

```yaml
optInLabel: review
githubReviewApprover: octocat
```

For other authors, DiffBadger checks that you added the `review` label, even when someone requests a review by comment or from the console. Leave the label on for later pushes, or remove it to stop future reviews. Drafts and skip rules still apply to automatic reviews.

If you leave out `githubReviewApprover`, anyone who can add the label can opt a pull request in, and people with write access can request a review by comment. You can also set these options under **Triggers** when there is no settings file.

**Upgrading an existing installation?** Update DiffBadger before adding `githubReviewApprover`. Older versions treat unknown settings as an invalid file and use the console settings instead.

## Features

DiffBadger looks at the riskiest changes first, double-checks potential findings, and reports how much of the change it reviewed. You can tailor each repository separately.

| What you want to do | Where to start |
|---|---|
| Review only certain branches, skip bots, or ignore generated files | [Triggers and Skipping](docs/guide.md#choose-what-gets-reviewed) |
| Choose a model, a fallback, and the reasoning effort | [Reviewer](docs/guide.md#tell-it-what-matters) |
| Teach DiffBadger your team's rules | [Review instructions](#review-instructions) |
| Include linked work, show an import diagram, or suggest fixes inline | **Reviewer** and **Comments** |
| Ask about a change or flag a false positive | [Comment commands](#comment-commands) |
| Compare costs by repository and model, check ratings, or export a CSV | [Analytics](docs/guide.md#track-cost-and-quality) |

<details>
<summary>What goes into a review?</summary>

DiffBadger can send the model short excerpts of related code and tests from the target branch. It uses the latest commit on the pull request to look for nearby requests when a form skips a reload and to compare files named by trusted review instructions.

A review covers up to four batches of changes. When DiffBadger spots a risky pattern, it asks the model to check it separately during the first pass. These checks cover database cleanup that selects targets dynamically, skipped form reloads, variable shadowing in syntax tree visitors, and timestamp comparisons that can hide successful updates.

The questions add some tokens to matching reviews. They share the existing review calls. DiffBadger verifies proposed findings before posting them. It can also take another look at a complex batch that appeared clean. A review uses up to eight model calls before retries or compatibility fallbacks.

</details>

## Configuration

Set server options in `.env`, which Git ignores. See [the Compose settings](.env.example) and [all server settings](src/server/config.ts).

### Connect a code host

- **GitHub.** Select **Create app on GitHub**, confirm the private GitHub App, and choose which repositories it can see. For an organization, enter its name before creating the app.
- **Azure DevOps.** Enter the organization URL. Use a personal access token to post as its owner or an Entra ID service principal to post as an app.

<details>
<summary>Azure DevOps permissions</summary>

| Access | Personal access token | Service principal with Basic access |
|---|---|---|
| Review pull requests | Code (Read) and Pull Request Threads (Read and write) | Read and Contribute to pull requests on the repositories |
| Receive webhooks | Service Hooks (Read, write and manage) | View subscriptions and Edit subscriptions |
| Read linked work | Work Items (Read) | Read on work items |

</details>

### Webhooks

**Early release.** Polling is in production use with GitHub and Azure DevOps. Webhooks have only been tested against fake hosts.

Webhooks let your code host notify DiffBadger as changes happen. They're on by default if you leave `DIFFBADGER_WEBHOOKS` unset.

1. Put DiffBadger behind an HTTPS reverse proxy that your code host can reach.
2. Set `DIFFBADGER_PUBLIC_URL` to that HTTPS address.
3. Set `DIFFBADGER_TRUSTED_PROXY` to the IP address or range the proxy connects from. Otherwise, new browsers behind it share a limit of 10 sign-in attempts per minute.

### Private network access

To use the console from another machine, keep polling on and set `DIFFBADGER_BIND` to the server's private IP. The console uses plain HTTP, so use HTTPS or a VPN on untrusted networks.

### Backup

Stop the container and back up the entire Docker data volume. Keep the database and `secret.key` private. If you supplied `DIFFBADGER_SECRET_KEY`, back up that value securely too. Without the original key, DiffBadger can't read stored credentials.

### Versions and updates

The installation above builds from `main`. The sidebar shows the version and, for a `-dev` build, the commit. Check the [release notes](https://github.com/kewlguy13x/diffbadger/releases) for any extra steps and replace `vX.Y.Z` below with the tag you want.

Once a day DiffBadger asks GitHub for the latest release. When there is a newer one, a link to its release notes appears under the version. Nothing about your install is sent, and DiffBadger never updates itself. Set `DIFFBADGER_UPDATES_URL=off` to turn the check off.

To update, back up the data volume, then switch to the new release and rebuild:

```sh
git fetch --tags &&
git checkout vX.Y.Z &&
docker compose up -d --build
```

## Comment commands

Write a separate comment in the pull request conversation. On GitHub you need write access. On Azure DevOps any project member can use commands, including in replies to the summary or another conversation thread. Replies on files are for feedback only.

```text
@diffbadger ask What happens if the customer cancels twice?
```

Start each command with `@diffbadger`. A finding keeps its 16-character ID across pushes. DiffBadger reuses the original inline thread when a nearby edit leaves one clear match for the same problem. It reports the new location in the summary. Where you see `[id]`, you can omit the ID if there's only one finding.

| After `@diffbadger` | What happens |
|---|---|
| `review`, `full review` | Review now or review the entire pull request again |
| `pause`, `resume` | Stop or restart automatic reviews for this pull request |
| `ask <question>`, `summarize`, `tests` | Answer a question, summarize the change, or suggest tests |
| `explain [id]`, `suggest [id]`, `recheck [id]` | Take a closer look at one finding |
| `dismiss <id>`, `reopen <id>` | Close or reopen a finding |
| `helpful [id]`, `false-positive [id]`, `intentional [id]` | Rate a finding, optionally adding a note |

### Feedback from ordinary comments

Reply directly to a DiffBadger finding with a clear verdict such as `Good catch, fixed in abc1234`, `False positive` or `This is intentional`. In a conversation comment, include the finding ID. If the pull request has only one finding, you can also start with `DiffBadger, good catch!`

**Analytics > Quality** shows inferred feedback separately. An explicit rating always takes precedence. Only explicit ratings affect the acceptance count, false positive rate and cost per confirmed defect. A reply never marks a finding fixed or dismissed.

This runs with comment commands enabled on published reviews. The same author permissions apply. DiffBadger uses local English phrase matching, skips ambiguous replies, and saves the verdict and attribution without copying the comment text. It makes no model calls or acknowledgement posts for inferred feedback.

Polling includes inline replies automatically. Existing GitHub Apps using webhooks need the **Pull request review comment** event enabled for inline replies. New webhook apps request it during setup. DiffBadger can recognize new replies to older threads. It does not import historical discussions.

## Review instructions

Add `DIFFBADGER.md` at the root of the repository you're reviewing. A `## Paths` heading limits a rule to matching files.

```markdown
## Paths `src/checkout/**`

- Flag a refund that can exceed the amount paid.
- Ask for a test that covers a second refund on the same order.
```

DiffBadger reads instructions from the pull request's target branch, including `AGENTS.md` and `CLAUDE.md` in the root and changed folders. A pull request can't rewrite its own review rules. Start with the [template](DIFFBADGER.example.md) or [DiffBadger's own rules](DIFFBADGER.md).

To manage settings in Git, commit [`.diffbadger.yml`](diffbadger.example.yml) on the default branch. A valid file controls **Triggers**, **Skipping**, and **Comments** and locks those tabs in the console. Omitted settings use their defaults.

## Tech Stack

DiffBadger uses TypeScript, Node.js 22, Fastify, SQLite, React 19, and Vite. Docker Compose runs the server and console in one container.

## Contributing

New features, integrations, bug fixes, performance improvements, and documentation contributions are welcome. Have an idea? [Suggest a feature](https://github.com/kewlguy13x/diffbadger/issues/new?template=feature_request.yml) or see the [contributing guide](CONTRIBUTING.md) to get started. Please [report vulnerabilities privately](SECURITY.md).

## License

DiffBadger is source-available under the [Apache License 2.0 with the Commons Clause 1.0](LICENSE). You can self-host it at home or at work, modify it, and keep your changes private.

You need separate permission to sell DiffBadger or charge for a product or service that gets all or a substantial part of its value from DiffBadger. That includes selling subscriptions to a hosted copy, even if you rename it.

If you redistribute DiffBadger or a modified version, include the full [license and Commons Clause](LICENSE), preserve the [credit to Kewlguy13x](NOTICE), and mark files you changed.
