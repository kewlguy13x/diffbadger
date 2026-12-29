// Browser end to end: the built portal against the real server and the fake
// hosts and model. Run after npm run build:
//   node --disable-warning=ExperimentalWarning tests/e2e/portal.ts
// Screenshots go to E2E_SHOTS (default volatile/e2e).
import assert from "node:assert/strict";
import { mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { chromium, type Page } from "playwright";
import { startStack, SETUP_CODE, ANTHROPIC_KEY } from "../fakes/stack.ts";

const shots = resolve(process.env.E2E_SHOTS ?? "volatile/e2e");
mkdirSync(shots, { recursive: true });
const PASSWORD = "portal test password";

// E2E_WEBHOOKS=on runs the webhook build; the default is polling, the LAN mode.
const stack = await startStack({
  webhooks: process.env.E2E_WEBHOOKS === "on",
  port: Number(process.env.PORT ?? 3100),
});
const base = stack.config.publicUrl;
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1360, height: 900 } });
const problems: string[] = [];
page.on("pageerror", (e) => problems.push(`page error: ${e.message}`));
page.on("console", (m) => {
  // Failed requests are checked by URL below, not by their console line.
  if (m.type() === "error" && !m.text().startsWith("Failed to load resource"))
    problems.push(`console: ${m.text()}`);
});
// Failed API calls the run causes on purpose; any other one fails the run.
const expectedFailures = [
  "400 POST /api/providers", // the rejected key in step 2
  "400 POST /api/github/manifest", // the mistyped organization in step 3
  "401 GET /api/snapshot", // after signing out
];
page.on("response", (r) => {
  if (r.status() < 400) return;
  const line = `${r.status()} ${r.request().method()} ${new URL(r.url()).pathname}`;
  if (!expectedFailures.includes(line)) problems.push(`request: ${line}`);
});

let step = 0;
async function check(name: string, run: (page: Page) => Promise<void>) {
  step++;
  const started = Date.now();
  try {
    await run(page);
    await page.screenshot({
      path: join(
        shots,
        `${String(step).padStart(2, "0")}-${name.replace(/\W+/g, "-")}.png`,
      ),
    });
    console.log(`ok ${step} ${name} (${Date.now() - started} ms)`);
  } catch (e) {
    await page
      .screenshot({
        path: join(shots, `${String(step).padStart(2, "0")}-FAILED.png`),
      })
      .catch(() => {});
    console.log(`not ok ${step} ${name}\n${(e as Error).stack}`);
    throw e;
  }
}
const dialog = () => page.locator("dialog[open]");
// Wait until a condition on the server side holds, such as a saved setting.
async function until(what: string, ok: () => boolean) {
  for (let i = 0; i < 60 && !ok(); i++) await page.waitForTimeout(100);
  assert.ok(ok(), what);
}
// Call the portal's API as the signed-in browser.
const portalApi = <T>(method: string, path: string, body?: unknown) =>
  page.evaluate(
    async ({ method, path, body }) => {
      const res = await fetch(path, {
        method,
        headers: {
          "x-diffbadger": "1",
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      if (!res.ok) throw new Error(`${res.status} ${method} ${path}`);
      return res.json();
    },
    { method, path, body },
  ) as Promise<T>;
// Let the page finish loading and moving: skeletons gone, fonts loaded and
// finite animations done, so a layout measurement sees the final layout.
async function settled() {
  await page.locator("main .skeleton").first().waitFor({ state: "detached" });
  await page.evaluate(async () => {
    await document.fonts.ready;
    await Promise.all(
      document
        .getAnimations()
        .filter((a) =>
          Number.isFinite(Number(a.effect?.getComputedTiming().endTime)),
        )
        .map((a) => a.finished.catch(() => {})),
    );
    await new Promise((r) =>
      requestAnimationFrame(() => requestAnimationFrame(r)),
    );
  });
}
async function openTab(name: string) {
  const tab = page.getByRole("tab", { name });
  await tab.click();
  await page
    .locator(`[role="tab"][aria-selected="true"]`, { hasText: name })
    .waitFor();
}
const toast = (text: string | RegExp) =>
  page.locator(".toast").filter({ hasText: text });

let failed = false;
try {
  await check("first run setup", async (p) => {
    await p.goto(base);
    await p.waitForFunction((t) => document.title === t, "Set up / DiffBadger");
    const license = await p.locator('link[rel="license"]').getAttribute("href");
    assert.equal(license, "/notices.txt");
    const response = await p.request.get(new URL(license, base).href);
    assert.ok(response.ok());
    const notices = await response.text();
    for (const file of ["NOTICE", "LICENSE"]) {
      assert.ok(notices.includes(readFileSync(file, "utf8").trim()), file);
    }
    await p.getByLabel("Setup code").fill(SETUP_CODE);
    await p.getByLabel("Admin password").fill(PASSWORD);
    await p.getByLabel("Confirm password").fill(PASSWORD);
    await p.getByRole("button", { name: "Finish setup" }).click();
    await p.getByRole("heading", { name: "Get started" }).waitFor();
    await p.getByText(/^Version \d+\.\d+\.\d+/).waitFor();
    // A newer release is linked under the version, and stays for the layout
    // checks below.
    const link = p.getByRole("link", { name: /^Update to/ });
    assert.equal(await link.count(), 0);
    stack.model.setRelease("v99.1.0");
    await stack.service.checkForUpdate();
    await p.reload();
    await link.waitFor();
    assert.equal((await link.innerText()).trim(), "Update to 99.1.0");
    assert.equal(
      await link.getAttribute("href"),
      "https://github.com/kewlguy13x/diffbadger/releases/tag/v99.1.0",
    );
  });

  await check("add an API key, rejected then accepted", async (p) => {
    await p.getByRole("button", { name: "Add API key" }).first().click();
    const d = dialog();
    await d.locator('input[type="password"]').fill("sk-not-a-real-key-1234");
    await d.getByRole("button", { name: "Test and add" }).click();
    await d.locator(".form-error").waitFor();
    await d.locator('input[type="password"]').fill(ANTHROPIC_KEY);
    await d.getByRole("button", { name: "Test and add" }).click();
    await toast("key added").waitFor();
    await d.waitFor({ state: "detached" });
  });

  await check("connect GitHub through the app manifest flow", async (p) => {
    await p.getByRole("button", { name: "Connect GitHub" }).first().click();
    const create = dialog().getByRole("button", {
      name: "Create app on GitHub",
    });
    await dialog().getByLabel("Organization").fill("Acme Inc.");
    await create.click();
    await dialog()
      .locator(".form-error", { hasText: "organization's name" })
      .waitFor();
    await dialog().getByLabel("Organization").fill("acme");
    const sent = p.waitForRequest((r) =>
      r.url().includes("/organizations/acme/settings/apps/new"),
    );
    await create.click();
    await sent;
    // Fake GitHub creates the app, installs it and sends the browser back.
    await p.waitForURL(/#Repositories\/?$|#Repositories\/add/, {
      timeout: 15_000,
    });
    await dialog().getByRole("heading", { name: "Add repositories" }).waitFor();
  });

  await check("add a repository with the wizard", async (p) => {
    const d = dialog();
    // Step 1: pick from what the app can see, with a way to grant more.
    await d
      .getByRole("link", { name: "Choose repositories on GitHub" })
      .waitFor();
    await d.getByRole("checkbox", { name: /acme\/widgets/ }).check();
    await p.screenshot({ path: join(shots, "04a-wizard-repositories.png") });
    await d.getByRole("button", { name: "Next" }).click();
    // Step 2: the reviewer, the first key and its newest model by default.
    await d.getByText("Step 2 of 3").waitFor();
    await d.getByRole("button", { name: "Next" }).click();
    // Step 3: what the repository starts with, read from the repository.
    await d.getByText("Step 3 of 3").waitFor();
    await d
      .getByText(/No lockfiles or generated files found to ignore/)
      .waitFor();
    await d.getByText(/Starts off:/).waitFor();
    await p.screenshot({ path: join(shots, "04b-wizard-confirm.png") });
    await d.getByRole("button", { name: "Add repository" }).click();
    await toast("Added acme/widgets").waitFor();
    await p
      .locator("tr, a")
      .filter({ hasText: "acme/widgets" })
      .first()
      .waitFor();
  });

  await check(
    "a new pull request is reviewed and shows in Activity",
    async (p) => {
      await stack.github.openPull({
        repo: stack.repos.widgets,
        title: "Parse request bodies",
        author: "dev",
        head: "feature/parse",
        files: {
          "src/api/parse.ts":
            "export function parse(input: string) {\n  return JSON.parse(input); // BUG(high): input is not validated FIX: validate before parsing\n}\n",
        },
      });
      await stack.sync();
      for (
        let i = 0;
        i < 100 && !stack.store.reviews(new Date(0).toISOString()).length;
        i++
      )
        await new Promise((r) => setTimeout(r, 100));
      await p.goto(`${base}/#Repositories`);
      await p
        .locator("tr, a")
        .filter({ hasText: "acme/widgets" })
        .first()
        .click();
      // Live refresh runs every 20 s; reload to read the new review now.
      await p.reload();
      await p.getByRole("tab", { name: "Activity" }).click();
      await p.getByText("Parse request bodies").first().waitFor();
      await p.getByText("1 finding").first().waitFor();
      await p.getByText("Parse request bodies").first().click();
      // The review shows as the pull request does: the summary comment and
      // the inline comment, rendered from the same Markdown.
      const summary = p.getByRole("region", { name: "Summary comment" });
      await summary
        .getByRole("heading", { name: "DiffBadger review" })
        .waitFor();
      await summary
        .getByText(/3 of 3 changed lines reviewed in this scope/)
        .waitFor();
      assert.equal(
        await summary.locator("strong", { hasText: "1 finding" }).count(),
        1,
        "the summary's Markdown is rendered, not shown as text",
      );
      const comment = p.getByRole("region", {
        name: "Comment on src/api/parse.ts line 2",
      });
      await comment.locator("strong", { hasText: "High" }).first().waitFor();
      await comment.getByText("input is not validated").first().waitFor();
      await p.screenshot({ path: `${shots}/activity-posted.png` });
      await p.getByText("2 model responses").first().waitFor();
      const inline = stack.github.reviewCommentsOn(
        stack.github.state.pulls.at(-1)!,
      );
      assert.equal(
        inline.length,
        1,
        "one inline comment posted on the fake GitHub",
      );
    },
  );

  await check("Review now from Activity", async (p) => {
    await p.getByRole("button", { name: "Review a pull request" }).click();
    const d = dialog();
    await d.getByRole("radio").first().waitFor();
    await d.getByRole("button", { name: /^Review #/ }).click();
    await toast(/^Reviewed #/).waitFor({ timeout: 20_000 });
    await p.getByText("On request").first().waitFor();
  });

  await check(
    "partial reviews keep open findings and stay out of the clean filter",
    async (p) => {
      const pull = stack.github.state.pulls.at(-1)!;
      await stack.github.push(pull, {
        files: { "src/wide.ts": "x".repeat(210000) + "\n" },
      });
      await stack.sync();
      await stack.github.comment(pull, "dev", "@diffbadger full review");
      await stack.sync();
      await p.reload();
      await p.getByRole("tab", { name: "Activity" }).click();
      await p
        .locator("summary")
        .filter({ hasText: "Partial review" })
        .first()
        .click();
      await p
        .getByText(/wide.ts .*line too large/)
        .first()
        .waitFor();
      await p.getByRole("button", { name: "No issues", exact: true }).click();
      assert.equal(await p.getByText("Parse request bodies").count(), 0);
      await p.getByRole("button", { name: "All", exact: true }).click();
    },
  );

  await check("reviewer tab reads files from the repository", async (p) => {
    await p.getByRole("tab", { name: "Reviewer" }).click();
    await p.getByText("AGENTS.md").first().waitFor();
    await p.getByText("DIFFBADGER.md").first().waitFor();
    await p.locator(".loading-line").waitFor({ state: "detached" });
    // A new context path shows its file once saved, without leaving the tab.
    const row = (status: string) =>
      p
        .locator(`li[data-status="${status}"]`)
        .filter({ hasText: "src/app.ts" });
    await p.getByPlaceholder("path/to/file.md").fill("src/app.ts");
    await p.getByRole("button", { name: "Add", exact: true }).click();
    await row("found").waitFor({ timeout: 10_000 });
    await p.getByRole("button", { name: "Stop reading src/app.ts" }).click();
    for (
      let i = 0;
      i < 60 && stack.store.repos()[0].contextPaths.includes("src/app.ts");
      i++
    )
      await p.waitForTimeout(100);
    assert.ok(!stack.store.repos()[0].contextPaths.includes("src/app.ts"));
  });

  await check(
    "shadow questions and feedback stay separate from published reviews",
    async (p) => {
      const pull = stack.github.state.pulls.at(-1)!;
      await stack.github.replyToReview(
        pull,
        stack.github.reviewCommentsOn(pull)[0],
        "dev",
        "Good catch, fixed in abc1234.",
      );
      await stack.sync();
      await p.reload();
      await p.getByRole("tab", { name: "Reviewer" }).click();
      await p.getByText(/Repository conventions · 1/).click();
      await p.getByText(/helpful \(inferred from PR comment\)/).waitFor();
      const repoUrl = p.url();
      await p.goto(`${base}/#Analytics`);
      await p.getByRole("button", { name: "Quality", exact: true }).click();
      await p
        .getByText("1 helpful · 0 false positive · 0 intentional")
        .waitFor();
      await p.getByText("0 findings rated").waitFor();
      const size = p.viewportSize()!;
      await p.setViewportSize({ width: 1920, height: 1080 });
      await p.screenshot({ path: join(shots, "quality-comments.png") });
      await p.setViewportSize(size);
      await p.goto(repoUrl);
      await stack.github.comment(
        pull,
        "dev",
        "@diffbadger helpful Prefer focused regression tests",
      );
      await stack.sync();
      await p.reload();
      await p.getByRole("tab", { name: "Reviewer" }).click();
      await p.getByText(/Repository conventions · 1/).click();
      await p.getByRole("button", { name: "Add to draft" }).click();
      assert.ok(!stack.store.repos()[0].options?.rules);
      await p.getByRole("button", { name: "Approve changes" }).click();
      const shadow = p.getByRole("switch", { name: "Shadow mode" });
      await shadow.click();
      const wait = async (on: boolean) => {
        for (
          let i = 0;
          i < 60 && !!stack.store.repos()[0].options?.shadow !== on;
          i++
        )
          await p.waitForTimeout(100);
        assert.equal(!!stack.store.repos()[0].options?.shadow, on);
      };
      await wait(true);
      const effort = p.getByRole("combobox", { name: "Reasoning effort" });
      const chooseEffort = async (name: string) => {
        await effort.click();
        const saved = p.waitForResponse(
          (r) =>
            r.url().includes("/api/repos/") && r.request().method() === "PATCH",
        );
        await p.getByRole("option", { name, exact: true }).click();
        assert.ok((await saved).ok());
      };
      assert.match(await effort.innerText(), /Provider default/);
      await chooseEffort("Medium");
      assert.equal(stack.store.repos()[0].options?.reasoningEffort, "medium");
      // Primary and fallback share one "Key · model" list; the primary is not
      // offered as its own fallback.
      const repo = stack.store.repos()[0];
      const primary = p.getByRole("combobox", { name: "Primary model" });
      assert.ok((await primary.innerText()).includes(" · " + repo.model));
      const fallback = p.getByRole("combobox", { name: "Fallback model" });
      assert.match(await fallback.innerText(), /Off/);
      await fallback.click();
      const offered = await p.getByRole("option").allInnerTexts();
      assert.ok(offered.length > 1);
      const own = new RegExp(
        " · " + repo.model.replace(/[.]/g, "\\.") + "(?![\\w.-])",
      );
      assert.ok(!offered.some((o) => own.test(o)));
      const chooseFallback = async (index: number) => {
        const saved = p.waitForResponse(
          (r) =>
            r.url().includes("/api/repos/") && r.request().method() === "PATCH",
        );
        await p.getByRole("option").nth(index).click();
        assert.ok((await saved).ok());
      };
      await chooseFallback(1);
      const chosen = stack.store.repos()[0].options?.fallback;
      assert.equal(chosen?.providerId, repo.providerId);
      assert.ok(chosen?.model && chosen.model !== repo.model);
      await p.screenshot({ path: join(shots, "reviewer-models.png") });
      await fallback.click();
      await chooseFallback(0);
      assert.equal(stack.store.repos()[0].options?.fallback ?? null, null);
      assert.equal(
        stack.store.repos()[0].options?.rules,
        "Prefer focused regression tests",
      );
      const before = stack.github.commentsOn(pull).length;
      await stack.github.comment(pull, "dev", "@diffbadger tests");
      await stack.sync();
      await p.reload();
      await p.getByRole("tab", { name: "Activity" }).click();
      await p.locator("summary").filter({ hasText: "Shadow" }).first().click();
      assert.equal(stack.github.commentsOn(pull).length, before + 1);
      await p.screenshot({ path: join(shots, "shadow-answer.png") });
      await p.getByRole("tab", { name: "Reviewer" }).click();
      assert.match(await effort.innerText(), /Medium/);
      await chooseEffort("Provider default");
      assert.equal(stack.store.repos()[0].options?.reasoningEffort, null);
      await shadow.click();
      await wait(false);
    },
  );

  await check("settings save to the server", async (p) => {
    await openTab("Triggers");
    const saved = () => JSON.stringify(stack.store.repos()[0].settings);
    const before = saved();
    await p.getByRole("switch").first().click();
    await until(
      "the switch change reached the server",
      () => saved() !== before,
    );
    await p.locator('.save-mark[data-state="saved"]').waitFor();
    await p.getByRole("switch").first().click();
    await until("switching back reached the server", () => saved() === before);
  });

  await check("a skip label can contain a space", async (p) => {
    await openTab("Skipping");
    const label = () => stack.store.repos()[0].settings.skipLabel;
    await p.getByRole("switch", { name: "Skip by label" }).click();
    await until("the skip label turned on", () => label() === "no-review");
    const input = p.getByRole("textbox", { name: "Skip label" });
    await input.fill("");
    // Typed key by key: a field that trims on every key would drop the space.
    await input.pressSequentially("skip review");
    await input.press("Enter");
    await until(
      "the label with a space was saved",
      () => label() === "skip review",
    );
    assert.equal(await input.inputValue(), "skip review");
    await p.getByRole("switch", { name: "Skip by label" }).click();
    await until("the skip label turned off", () => label() === "");
  });

  await check(
    "another repository does not inherit a label draft",
    async (p) => {
      const { repos: available } = await portalApi<{
        repos: { connectionId: string; externalId: string; name: string }[];
      }>("GET", "/api/available-repos");
      const docs = available.find((r) => r.name.endsWith("docs"));
      assert.ok(docs, "the fake app can see acme/docs");
      const widgets = stack.store.repos()[0];
      const added = await portalApi<{ id: string }>("POST", "/api/repos", {
        connectionId: docs.connectionId,
        externalId: docs.externalId,
        providerId: widgets.providerId,
        model: widgets.model,
      });
      const optIn = () =>
        p.getByRole("switch", { name: "Only pull requests with a label" });
      const input = () => p.getByRole("textbox", { name: "Opt-in label" });
      const optInOf = (id: string) =>
        stack.store.repos().find((r) => r.id === id)!.settings.optInLabel;
      // acme/widgets keeps its own label.
      await p.goto(`${base}/#Repositories/${widgets.id}`);
      await openTab("Triggers");
      await optIn().click();
      await input().fill("label-a");
      await input().press("Enter");
      await until(
        "the widgets label was saved",
        () => optInOf(widgets.id) === "label-a",
      );
      const approver = p.getByRole("textbox", {
        name: "GitHub approver (optional)",
      });
      await approver.fill("alice");
      await approver.press("Enter");
      await until(
        "the GitHub approver was saved",
        () =>
          stack.store.repo(widgets.id)?.settings.githubReviewApprover ===
          "alice",
      );
      const author = p.getByRole("textbox", { name: "Author", exact: true });
      await author.fill("bob");
      await p.getByText("Only @alice can approve", { exact: false }).waitFor();
      await author.fill("Alice");
      await p.getByText("Would be reviewed", { exact: true }).waitFor();
      // acme/docs turns the label on with the default name. Reload so the
      // portal reads the repository the API call just added.
      await p.goto(`${base}/#Repositories/${added.id}`);
      await p.reload();
      await p.getByRole("heading", { name: "acme/docs" }).first().waitFor();
      await openTab("Triggers");
      await optIn().click();
      await until(
        "the docs label was saved",
        () => optInOf(added.id) === "ai-review",
      );
      assert.equal(await input().inputValue(), "ai-review");
      assert.equal(await approver.inputValue(), "");
      // Back on acme/widgets the field shows its label, and leaving the field
      // saves nothing from the other repository.
      await p.goto(`${base}/#Repositories/${widgets.id}`);
      await openTab("Triggers");
      assert.equal(await input().inputValue(), "label-a");
      assert.equal(await approver.inputValue(), "alice");
      await input().focus();
      await input().blur();
      assert.equal(optInOf(widgets.id), "label-a");
      await optIn().click();
      await until(
        "the widgets label turned off",
        () => optInOf(widgets.id) === "",
      );
      assert.equal(
        stack.store.repo(widgets.id)?.settings.githubReviewApprover,
        "",
      );
      await portalApi("DELETE", `/api/repos/${added.id}`);
      await p.reload();
      await openTab("Triggers");
    },
  );

  await check("webhook test or check now from the header menu", async (p) => {
    await p.getByRole("button", { name: "More actions" }).click();
    if (stack.config.webhooks) {
      await p.getByRole("button", { name: "Send a test delivery" }).click();
      await toast("Test delivery received").waitFor();
    } else {
      await p.getByRole("button", { name: "Check for changes now" }).click();
      await toast("Checked GitHub").waitFor();
      await p.getByText("Last check").first().waitFor();
    }
  });

  await check("Review now keeps its pick through a refresh", async (p) => {
    await stack.github.openPull({
      repo: stack.repos.widgets,
      title: "Tidy the readme",
      author: "dev",
      head: "docs/readme",
      files: { "README.md": "# Widgets\n\nA tidy readme.\n" },
    });
    await openTab("Activity");
    let listed = 0;
    const count = (r: { url(): string }) => {
      if (/\/api\/repos\/[^/]+\/pulls$/.test(new URL(r.url()).pathname))
        listed++;
    };
    p.on("request", count);
    await p.getByRole("button", { name: "Review a pull request" }).click();
    const radios = dialog().getByRole("radio");
    await radios.nth(1).waitFor();
    await radios.nth(1).click();
    assert.equal(await radios.nth(1).getAttribute("aria-checked"), "true");
    // A visible tab refreshes the snapshot when it becomes visible again.
    const fresh = p.waitForResponse((r) => r.url().endsWith("/api/snapshot"));
    await p.evaluate(() =>
      document.dispatchEvent(new Event("visibilitychange")),
    );
    await fresh;
    await p.evaluate(
      () =>
        new Promise((r) =>
          requestAnimationFrame(() => requestAnimationFrame(r)),
        ),
    );
    p.off("request", count);
    assert.equal(listed, 1, "the refresh did not read the pull requests again");
    assert.equal(await radios.nth(1).getAttribute("aria-checked"), "true");
    await dialog().getByRole("button", { name: "Cancel" }).click();
    await dialog().waitFor({ state: "detached" });
  });

  await check("check a pull request from a pasted link", async (p) => {
    const pull = await stack.github.openPull({
      repo: stack.repos.widgets,
      title: "Draft the parser",
      author: "dev",
      head: "draft/parser",
      draft: true,
      files: { "src/parser.ts": "export const parser = 1;\n" },
    });
    await stack.sync();
    const widgets = stack.store.repos()[0];
    const url = `${widgets.url}/pull/${pull.number}/files`;
    // Pasted into the Ctrl+K palette, the link is offered as a check.
    await p.keyboard.press("Control+k");
    const search = p.getByRole("combobox", {
      name: "Search, or paste a pull request link",
    });
    await search.waitFor();
    await search.fill(url);
    await p
      .getByRole("option", {
        name: new RegExp(`^Check pull request #${pull.number} in acme/widgets`),
      })
      .click();
    const d = dialog();
    await d.getByRole("heading", { name: "Check a pull request" }).waitFor();
    const verdict = d.locator(".verdict");
    await verdict.getByText("Would wait").waitFor();
    await verdict
      .getByText("It's a draft. Reviewed when marked ready")
      .waitFor();
    await verdict.getByRole("link", { name: "Open Triggers" }).waitFor();
    const facts = d.locator(".check-facts");
    await facts.getByText("Target branch").waitFor();
    await facts.getByText("main", { exact: true }).waitFor();
    assert.equal(
      await d.locator(".check-title").innerText(),
      `#${pull.number} Draft the parser`,
    );
    await p.screenshot({ path: `${shots}/pull-check.png` });
    await d.getByRole("button", { name: "Close" }).last().click();
    await dialog().waitFor({ state: "detached" });

    // From Activity, by number.
    await openTab("Activity");
    await p.getByRole("button", { name: "Check a pull request" }).click();
    await dialog()
      .getByRole("textbox", { name: "Pull request" })
      .fill(String(pull.number));
    await dialog().getByRole("button", { name: "Check", exact: true }).click();
    await dialog().locator(".verdict").getByText("Would wait").waitFor();
    await dialog().getByRole("button", { name: "Close" }).last().click();
    await dialog().waitFor({ state: "detached" });
  });

  await check("connect Azure DevOps on Providers", async (p) => {
    await p.goto(`${base}/#Providers`);
    await p
      .getByRole("button", { name: "Connect Azure DevOps" })
      .first()
      .click();
    const d = dialog();
    await d.locator("input").first().fill(stack.azure.orgUrl);
    await d.locator('input[type="password"]').fill(stack.azure.pat);
    await d
      .getByRole("button", { name: /Connect/ })
      .last()
      .click();
    await d.waitFor({ state: "detached" });
    await p.getByText("contoso").first().waitFor();
  });

  await check(
    "switch an Azure DevOps connection to a service principal",
    async (p) => {
      await p.goto(`${base}/#Providers`);
      await p
        .getByRole("button", { name: "Replace credentials for contoso" })
        .first()
        .click();
      const d = dialog();
      await d.getByRole("button", { name: "Service principal" }).click();
      const sp = stack.azure.servicePrincipal;
      await d.getByLabel("Tenant ID").fill(sp.tenantId);
      await d.getByLabel("Client ID").fill(sp.clientId);
      await d.getByLabel("Client secret").fill(sp.clientSecret);
      // Ten days out, so the connection warns about it.
      const soon = new Date(Date.now() + 10 * 86_400_000)
        .toISOString()
        .slice(0, 10);
      await d.getByLabel("Secret expires").fill(soon);
      await p.screenshot({ path: join(shots, "azure-service-principal.png") });
      await d.getByRole("button", { name: "Replace" }).click();
      await d.waitFor({ state: "detached" });
      await p
        .getByText(/service principal/)
        .first()
        .waitFor();
      await p.locator(".connection-list .expiring").first().waitFor();
      await p.screenshot({ path: join(shots, "azure-connections.png") });
    },
  );

  await check("analytics shows the spend", async (p) => {
    await p.goto(`${base}/#Analytics`);
    const visible = (text: string) =>
      p.getByText(text).filter({ visible: true }).first();
    await visible("acme/widgets").waitFor();
    await visible("claude-opus-5-5").waitFor();
    const csv = p.waitForEvent("download");
    await p.getByRole("button", { name: "Export CSV" }).click();
    const file = await (await csv).path();
    const { readFileSync } = await import("node:fs");
    assert.match(
      readFileSync(file, "utf8"),
      /event_to_result_ms,settle_ms,queue_ms/,
    );
    assert.match(readFileSync(file, "utf8"), /acme\/widgets/);
  });

  await check(
    "quality shows explicit feedback and measured coverage",
    async (p) => {
      await p.getByRole("button", { name: "Quality", exact: true }).click();
      await p.getByText("1 finding rated").waitFor();
      await p.getByText("Feedback from PR comments").waitFor();
      await p
        .getByText("0 helpful · 0 false positive · 0 intentional")
        .waitFor();
      await p.getByText("Median review time").waitFor();
      await p.getByText("Context cache hits").waitFor();
      await p.getByText("Coverage", { exact: true }).waitFor();
      await p.getByText("acme/widgets", { exact: true }).first().waitFor();
    },
  );

  await check("the browser tab shows the logo and the open page", async (p) => {
    for (const icon of ["/favicon-32.png", "/favicon-192.png"]) {
      const res = await p.request.get(base + icon);
      assert.equal(res.status(), 200, icon);
      assert.equal(res.headers()["content-type"], "image/png", icon);
    }
    assert.ok(
      await p.locator('link[rel="icon"][href="/favicon-32.png"]').count(),
    );
    for (const name of ["Home", "Analytics", "Repositories", "Providers"]) {
      await p.locator(".d-nav a", { hasText: name }).click();
      await p.waitForFunction(
        (t) => document.title === t,
        `${name} / DiffBadger`,
      );
    }
    // A repository names itself and its tab; leaving it gives the page back.
    await p
      .locator("a, tr")
      .filter({ hasText: "acme/widgets" })
      .first()
      .click();
    await p.getByRole("tab", { name: "Reviewer" }).waitFor();
    await p.waitForFunction(
      (t) => document.title === t,
      "Reviewer · acme/widgets / DiffBadger",
    );
    await p.getByRole("tab", { name: "Skipping" }).click();
    await p.waitForFunction(
      (t) => document.title === t,
      "Skipping · acme/widgets / DiffBadger",
    );
    await p.locator(".d-nav a", { hasText: "Home" }).click();
    await p.waitForFunction((t) => document.title === t, "Home / DiffBadger");
    // Opened straight from a link, the repository title still wins.
    await p.goBack();
    await p.reload();
    await p.waitForFunction(
      (t) => document.title === t,
      "Reviewer · acme/widgets / DiffBadger",
    );
  });

  await check(
    "a settings file in the repository locks the settings",
    async (p) => {
      const repoId = await p.evaluate(
        async () =>
          (
            (await (await fetch("/api/snapshot")).json()) as {
              repos: { id: string }[];
            }
          ).repos[0].id,
      );
      await p.goto(`${base}/#Repositories/${repoId}`);
      await p.getByRole("tab", { name: "Skipping" }).click();
      await p.getByText("These settings are saved in DiffBadger").waitFor();
      // Export what is saved, to commit as the file.
      await p
        .getByRole("button", { name: "Export as .diffbadger.yml" })
        .click();
      const text = dialog().getByRole("textbox", { name: ".diffbadger.yml" });
      await p.waitForFunction(() =>
        (
          document.querySelector(".settings-file-text") as HTMLTextAreaElement
        )?.value.startsWith("# DiffBadger review settings"),
      );
      assert.match(await text.inputValue(), /# DiffBadger review settings/);
      await p.screenshot({ path: join(shots, "13a-settings-file-export.png") });
      await dialog().getByRole("button", { name: "Close" }).last().click();

      // A file with a mistake: a warning, and the settings stay editable.
      stack.github.setFile(
        stack.repos.widgets,
        "main",
        ".diffbadger.yml",
        "minSeverity: urgent\n",
      );
      await p.getByRole("button", { name: "Check again" }).click();
      await p.getByRole("alert").filter({ hasText: "has errors" }).waitFor();
      assert.equal(await p.getByRole("switch").first().isDisabled(), false);

      // A valid file: the settings come from it and lock.
      stack.github.setFile(
        stack.repos.widgets,
        "main",
        ".diffbadger.yml",
        "minSeverity: high\nskipLabel: no-review\n",
      );
      await p.getByRole("button", { name: "Check again" }).click();
      await p.getByText("Locked: set in").waitFor();
      for (const sw of await p.getByRole("switch").all())
        assert.equal(await sw.isDisabled(), true);
      await p.screenshot({ path: join(shots, "13b-settings-file-locked.png") });
      const size = p.viewportSize()!;
      await p.setViewportSize({ width: 390, height: 844 });
      await p.screenshot({ path: join(shots, "13c-settings-file-phone.png") });
      await p.setViewportSize(size);
      await p.getByRole("tab", { name: "Comments" }).click();
      const high = p.getByRole("button", { name: "High", exact: true });
      assert.equal(await high.getAttribute("aria-pressed"), "true");
      assert.equal(await high.isDisabled(), true);
      await p.getByRole("tab", { name: "Triggers" }).click();
      await p.getByText("Locked: set in").waitFor();
      // The tester on the Triggers tab still works while the settings lock.
      assert.equal(
        await p.locator(".tester input, .tester select").first().isDisabled(),
        false,
      );
    },
  );

  await check("every page fits laptop and phone widths", async (p) => {
    // Every page and repository tab, at widths from a wide laptop down to a
    // phone: nothing may scroll the page sideways, spill out of its card or
    // dialog, or stick out past the box that holds it.
    const repoId = await p.evaluate(
      async () =>
        (
          (await (await fetch("/api/snapshot")).json()) as {
            repos: { id: string }[];
          }
        ).repos[0].id,
    );
    const pages = ["Home", "Analytics", "Repositories", "Providers"];
    const tabs = ["Reviewer", "Triggers", "Skipping", "Comments", "Activity"];
    const found: string[] = [];
    const measure = (where: string) =>
      p
        .evaluate(() => {
          const out: string[] = [];
          const name = (el: Element) =>
            el.tagName.toLowerCase() +
            (el.className && typeof el.className === "string"
              ? "." + el.className.trim().split(/\s+/).join(".")
              : "") +
            ` "${(el.textContent ?? "").trim().slice(0, 30)}"`;
          const over = document.documentElement.scrollWidth - innerWidth;
          if (over > 1) out.push(`page scrolls sideways by ${over}px`);
          const main = document.querySelector("main");
          if (!main) return out;
          for (const box of main.querySelectorAll(".card, .stat")) {
            if (box.scrollWidth - box.clientWidth <= 1) continue;
            // Name the element that reaches furthest right, to say what to fix.
            let widest: Element = box;
            let right = 0;
            for (const el of box.querySelectorAll("*")) {
              const r = el.getBoundingClientRect().right;
              if (r > right) [widest, right] = [el, r];
            }
            out.push(
              `${name(box)} is ${box.scrollWidth - box.clientWidth}px too narrow for ${name(widest)}`,
            );
          }
          // Cells of a row share one top and bottom, so its divider is one line.
          // Rows laid out as cards on narrow screens stack their cells instead.
          for (const row of main.querySelectorAll("tr")) {
            if (getComputedStyle(row).display !== "table-row") continue;
            const edges = [...row.children].map((cell) => {
              const r = cell.getBoundingClientRect();
              return `${Math.round(r.top)} to ${Math.round(r.bottom)}`;
            });
            if (new Set(edges).size > 1)
              out.push(`${name(row)} has uneven cells: ${edges.join(", ")}`);
          }
          // Anything past the right edge of main. Content inside a box that
          // scrolls or clips (a wide table on a phone, the tab bar) is meant
          // to be wider than that box, so it is left out.
          const mainRight = main.getBoundingClientRect().right;
          const clipped = (el: Element) => {
            for (let a = el.parentElement; a && a !== main; a = a.parentElement)
              if (getComputedStyle(a).overflowX !== "visible") return true;
            return false;
          };
          for (const el of main.querySelectorAll("*")) {
            const r = el.getBoundingClientRect();
            if (!r.width || !r.height || clipped(el)) continue;
            if (r.right > mainRight + 1)
              out.push(
                `${name(el)} sticks out ${Math.round(r.right - mainRight)}px`,
              );
          }
          return [...new Set(out)].slice(0, 5);
        })
        .then((list) => found.push(...list.map((l) => `${where}: ${l}`)));
    for (const width of [1280, 1050, 900, 390]) {
      await p.setViewportSize({ width, height: 800 });
      for (const page of pages) {
        await p.goto(`${base}/#${page}`);
        await p.locator("main h1").first().waitFor();
        await settled();
        await measure(`${width}px ${page}`);
      }
      await p.goto(`${base}/#Repositories/${repoId}`);
      for (const tab of tabs) {
        await openTab(tab);
        await settled();
        await measure(`${width}px repository ${tab}`);
      }
    }
    await p.setViewportSize({ width: 1050, height: 800 });
    await p.goto(`${base}/#Analytics`);
    await p.locator(".chart-axis span").first().waitFor();
    const axis = await p.locator(".chart-axis span").allTextContents();
    if (new Set(axis).size !== axis.length)
      found.push(`analytics axis labels repeat: ${axis.join(", ")}`);
    await p.setViewportSize({ width: 1360, height: 900 });
    assert.deepEqual(found, [], "layout problems");
  });

  await check("sign out and back in", async (p) => {
    await p.getByRole("button", { name: "Account" }).first().click();
    await p.getByRole("button", { name: "Sign out" }).click();
    await p.waitForFunction(
      (t) => document.title === t,
      "Sign in / DiffBadger",
    );
    await p.getByLabel("Password").fill(PASSWORD);
    await p.getByRole("button", { name: "Sign in" }).click();
    await p.locator(".brand").waitFor();
  });

  assert.deepEqual(
    problems,
    [],
    "no page errors or unexpected failed requests",
  );
} catch (e) {
  if (!(e as Error).stack?.includes("check ("))
    console.log((e as Error).message);
  failed = true;
} finally {
  await browser.close();
  await stack.close();
}
console.log(
  failed ? "E2E FAILED" : `E2E PASSED (${step} steps), screenshots in ${shots}`,
);
process.exit(failed ? 1 : 0);
