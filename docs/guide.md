# Using DiffBadger

This guide goes from a fresh install to your first review, then covers the settings you are most likely to change. Each number in a screenshot matches a comment below it. The repositories, people and costs shown are made up.

- [Set up](#set-up)
- [Read a review](#read-a-review)
- [Talk to DiffBadger](#talk-to-diffbadger)
- [Tell it what matters](#tell-it-what-matters)
- [Choose what gets reviewed](#choose-what-gets-reviewed)
- [Track cost and quality](#track-cost-and-quality)
- [When a review does not show up](#when-a-review-does-not-show-up)

## Set up

You need a running DiffBadger, an API key from Anthropic, OpenAI or an OpenAI-compatible provider, and permission to create a GitHub App or an Azure DevOps token. The [README](../README.md#usage) covers starting DiffBadger with Docker Compose, with webhooks or on a private network.

### 1. Sign in for the first time

Get the setup code from the log:

```sh
docker compose logs app | grep "First run"
```

Open the address in the newest of those lines. The code changes each time DiffBadger restarts, until setup is finished.

![The first-run screen, with fields for the setup code and the admin password](images/setup.png)

1. **Setup code** from the log.
2. **Admin password**, at least 10 characters, entered twice.
3. **Finish setup** signs you in.

Home then lists what is left to do.

![Home with the Get started list: add a key, connect a code host, add a repository, get a review](images/get-started.png)

1. The step you are on.
2. The button that starts it.
3. How many steps are done.

### 2. Add an API key

Select **Add API key**. DiffBadger tracks what reviews cost but does not cap it, so set a spending limit in your provider's console.

![The Add API key dialog with Anthropic selected](images/add-api-key.png)

1. The provider the key is from. **OpenAI-compatible** covers other services that use the same API.
2. An optional name, useful when you have more than one key.
3. The key. After you save it, only its last four characters are shown.
4. **Test and add** checks that the key works before saving it.

### 3. Connect GitHub or Azure DevOps

**GitHub.** Select **Connect GitHub**. DiffBadger creates a private GitHub App, and reviews are posted by the app, not by you.

![The Connect GitHub dialog](images/connect-github.png)

1. An optional name for the app. It is the name your team sees on reviews, and it must be unique on GitHub.
2. To review an organization's repositories, enter its name as it appears in its GitHub address. You usually need to be an owner of the organization. For your own repositories, leave this empty.
3. If you already have a GitHub App for DiffBadger, enter its details here instead.
4. **Create app on GitHub** takes you to GitHub, where you confirm the app and choose the repositories it can see.

GitHub lets only the account that owns the app install it. To review both your own repositories and an organization's, connect GitHub once for each.

**Azure DevOps.** Select **Connect Azure DevOps**.

![The Connect Azure DevOps dialog, with the token scopes listed under the token field](images/connect-azure-devops.png)

1. Your organization's address.
2. How DiffBadger signs in. A **personal access token** posts reviews under its owner's name, so use a dedicated account. A **service principal** posts as an app.
3. The token, with the scopes it needs listed underneath.
4. **Connect** adds the organization, and its repositories become available to add.

### 4. Add a repository

Select **Add repository** and choose what to review.

![Step 1 of Add repositories, with one repository selected](images/add-repository.png)

1. Every repository DiffBadger can see. Select one or more.
2. If one is missing, the GitHub App has no access to it. Follow the link to add it on GitHub.
3. **Next** goes on to the API key and model.

The second step asks for the API key and model. The last one shows how the repository starts out.

![The last step of Add repositories, listing what starts on and off](images/add-repository-confirm.png)

1. What DiffBadger found in the repository and will skip: here a lockfile and Dependabot's pull requests.
2. **Shadow mode** keeps reviews in the console and posts nothing, which is a safe way to try DiffBadger. Reviews still use your API key.
3. The settings every repository starts with. You can [change them](#choose-what-gets-reviewed) later.
4. **Add repository** starts reviewing new pull requests.

### 5. Get your first review

Open a pull request, and DiffBadger reviews it. Pull requests that were already open wait until their next push. To review one sooner, open the repository's **Activity** tab and select **Review a pull request**.

## Read a review

**Activity** lists every review of a repository, along with the pull requests that were skipped or are waiting, and why.

![The Activity tab, with a review that has two findings and a draft that is waiting](images/activity.png)

1. When the last event arrived from GitHub. With webhooks off, this is **Last check** instead.
2. **Review a pull request** starts a review now.
3. **Check a pull request** explains [why one was or was not reviewed](#when-a-review-does-not-show-up).
4. A finished review, with its findings and cost. Select it to open it.
5. A pull request that was not reviewed, and the reason: this one is still a draft.

Select a review to see its comments as they were posted on the pull request. This is the summary comment:

![A summary comment with one high and one medium finding](images/review-summary.png)

1. What the review cost, and when it ran.
2. How many of the changed lines were reviewed.
3. What the change does.
4. How closely to look, why, and which file to read first.
5. The findings, most severe first. Each has an ID for use in [commands](#talk-to-diffbadger).

Each finding is also posted on the line it is about.

![Two inline comments, each with a suggested change](images/review-comments.png)

1. The file and line the comment is on.
2. The severity and a one-line description.
3. What goes wrong, with an example.
4. A suggested fix. These appear only if **Suggested fixes** is on in the [Comments tab](#choose-what-gets-reviewed).

When you push again, DiffBadger waits five minutes for more commits, then reviews what is new. It updates the same summary comment.

![The updated summary: one finding still open, the other listed as fixed](images/review-after-push.png)

1. **existing**: found earlier and still there. A finding listed as **still open** was not found again, but its code has not changed.
2. **fixed**: found earlier, and the code it was about has changed.

DiffBadger is advisory. It comments, but it never approves, blocks or merges a pull request.

## Talk to DiffBadger

Write a command as its own comment on the pull request. For example:

| Comment | What happens |
|---|---|
| `@diffbadger review` | Reviews now, even if the pull request is a draft |
| `@diffbadger ask Does this change what tax is charged on?` | Answers in a reply |
| `@diffbadger explain b25906cf0c7ea363` | Explains that finding |
| `@diffbadger dismiss b25906cf0c7ea363` | Stops reporting that finding while its code stays the same |
| `@diffbadger pause` | Stops automatic reviews of this pull request |

On GitHub, write it in the pull request's main conversation, not as a reply on a line. Commands work there for people with write access. On Azure DevOps, they work for any project member. The README has [every command](../README.md#comment-commands).

Answers are kept in Activity too.

![A question and its answer in Activity](images/ask.png)

1. The question, as it was asked on the pull request.
2. The answer DiffBadger posted.
3. What the answer cost.
4. **Review again** runs a new review of the pull request with the current settings.

## Tell it what matters

DiffBadger reads instructions from files in your repository. The **Reviewer** tab shows which ones it found.

![The Instructions section of the Reviewer tab, listing the files DiffBadger reads](images/instructions.png)

1. Background about the project. DiffBadger looks for `AGENTS.md` and `CLAUDE.md`, and it is fine if one is missing.
2. `DIFFBADGER.md` holds your review instructions. It is read last and wins where the files disagree.
3. When this is on, an `AGENTS.md` or `CLAUDE.md` in a subfolder applies to changes in that folder.
4. Add any other file worth reading, such as a style guide.

A short `DIFFBADGER.md` is enough to start:

```markdown
# Review instructions

Checkout handles real money. Look hardest at totals, tax and discounts.

## Paths `src/checkout/**`
- Flag any total that can go below zero.
- Flag a price change that has no test.

## Skip
- Formatting. Prettier handles it.
```

Instructions come from the pull request's target branch, so a pull request cannot change how it is reviewed. [DIFFBADGER.example.md](../DIFFBADGER.example.md) has a longer guide and a skeleton to copy.

The Reviewer tab also sets the model.

![The Model section of the Reviewer tab](images/reviewer.png)

1. The API key and model that review this repository, with an estimated cost per pull request and per month.
2. An optional second model, used when the first is unavailable, rate limited or keeps giving unusable answers.
3. How hard the model thinks. More effort can cost more and take longer.

## Choose what gets reviewed

Each repository has its own settings, on three tabs.

**Triggers** decides when a review starts.

![The Triggers tab](images/triggers.png)

1. What the current settings do, in plain words.
2. Whether drafts wait until they are marked ready.
3. Choose an opt-in label. On GitHub, you can also name one person who approves reviews.
4. Review only pull requests into certain branches, such as `main` or `release/*`.
5. Whether new commits get another review. The settings below it control how long to wait and how much to review again.

**Skipping** decides what is left out.

![The Skipping tab](images/skipping.png)

1. Files that are never sent to the model, such as lockfiles and generated code.
2. Leaves out pull requests from any bot, and from the accounts you list.
3. What to do with very large pull requests: post only a summary, or skip them.
4. A label that stops a pull request from being reviewed. It is off to start with.

**On a public repository, set the opt-in label.** Anyone can open a pull request there, and each review is charged to your API key. By default, anyone who can add that label can start an automatic review.

To review your own GitHub pull requests automatically, enter your username under **GitHub approver** or set [`githubReviewApprover`](../README.md#public-repositories) in your settings file. Only you can approve other authors' pull requests. If someone else already added the label, remove it and add it yourself. In polling mode, let DiffBadger see the removal before adding it again. **Check for changes now** does this immediately. Remove the label to stop reviews on future pushes.

**Comments** decides what is posted on the pull request.

![The Comments tab](images/comments.png)

1. One summary comment, comments on the lines, or both.
2. The most line comments one review can post. The rest are listed in the summary.
3. Findings below this severity are not posted.
4. Adds a fix that can be applied from the pull request, when the fix is clear. It is off to start with, and turned on here.

### Keep the settings in the repository

To review settings changes like code, commit them as `.diffbadger.yml` on the default branch. **Export as .diffbadger.yml** shows the current settings as a file to copy and commit. For example:

```yaml
ignorePaths:
  - package-lock.json
skipBots: true
bots:
  - dependabot[bot]
skipLabel: no-review
suggestFixes: true
```

While the file is there, it sets all three tabs and they are locked in the console. A setting you leave out uses its default, not the value saved in the console, and no files or bots are skipped unless the file says so. If the file has a mistake, DiffBadger shows a warning and uses the settings saved in the console. [diffbadger.example.yml](../diffbadger.example.yml) lists every setting with its default.

![The Skipping tab, locked because the settings come from .diffbadger.yml](images/settings-file.png)

1. The settings now come from the file, so the controls below are locked.
2. **Open file** shows it on GitHub.
3. **Check again** reads the file now. Otherwise a change is picked up within a minute.

## Track cost and quality

**Home** shows every repository at a glance.

![Home with three repositories](images/home.png)

1. Search the console, or paste a pull request link to check it.
2. Cost and pull requests for the last 30 days, and how the cost compares with the 30 days before.
3. One repository's cost and pull requests, with a line showing its recent daily cost.
4. The repository and whether it is being reviewed. Select the card to open it.
5. The latest review.

**Analytics** breaks the cost down by day, model and repository. A cost is shown as unknown when the model has no public price.

![The Spend view of Analytics](images/analytics.png)

1. Switch between **Spend** and **Quality**.
2. The period and repositories to include.
3. What one pull request costs on average.
4. The cost of each day.
5. **Export CSV** downloads the numbers.

**Quality** shows how useful the findings are. It is based on ratings from your team, so ask them to comment `@diffbadger helpful` or `@diffbadger false-positive`, followed by the finding's ID.

![The Quality view of Analytics](images/quality.png)

1. Findings your team marked as helpful.
2. The share of rated findings marked as false positives.
3. Findings a later review marked as fixed.
4. The cost of all reviews divided by the number of helpful findings.
5. The typical time from an event, such as a push, to the posted review. It includes any waiting.

**Feedback from PR comments** counts clear replies like `Good catch!`, `Not a bug` and `By design` separately. Reply on the finding itself or include its ID in a conversation comment. Look under **Reviewer > Repository conventions** for the author and finding behind each estimate. Only the latest clear reply counts per finding. An explicit rating replaces the estimate and takes priority over later replies. [How comment feedback works](../README.md#feedback-from-ordinary-comments).

![Quality shows one helpful reply and zero explicit ratings](images/quality-comments.png)

## When a review does not show up

Paste the pull request's link into the search box at the top of the console, or select **Check a pull request** in Activity. DiffBadger says what it would do with the pull request, and why.

![The check for a draft pull request: it would wait, because it is a draft](images/check-pull-request.png)

1. The pull request's number or link.
2. What DiffBadger would do now, and why.
3. The settings tab that decides it.
4. What has happened with this pull request so far.
5. **Review now** bypasses automatic triggers and skip rules. A named GitHub approver's label is still required on other authors' pull requests.

If no events are listed, the pull request may have been opened before you added the repository. Push a commit to it, or select **Review now**.

If events still do not arrive, open the menu next to **Pause reviews**. **Send a test delivery** checks the webhook; on GitHub it sends the last event again, so there has to be an earlier one. With webhooks off, select **Check for changes now** instead.
