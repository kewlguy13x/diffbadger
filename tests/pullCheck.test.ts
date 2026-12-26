// Pasted pull request links matched to added repositories.
import { test } from "node:test";
import assert from "node:assert/strict";
import { findPull } from "../src/server/pullCheck.ts";
import type { Host } from "../src/shared/types.ts";

type Repo = { id: string; host: Host; url: string };

// Repository links as app.ts webUrl() builds them.
const azureUrl = (orgUrl: string, project: string, name: string) =>
  `${orgUrl}/${encodeURIComponent(project)}/_git/${encodeURIComponent(name)}`;

const repos: Repo[] = [
  { id: "gh", host: "GitHub", url: "https://github.com/acme/widgets" },
  {
    id: "ghe",
    host: "GitHub",
    url: "http://127.0.0.1:4100/web/acme/pull",
  },
  {
    id: "az",
    host: "Azure DevOps",
    url: azureUrl("https://dev.azure.com/contoso", "Platform", "api"),
  },
  {
    id: "space",
    host: "Azure DevOps",
    url: azureUrl("https://dev.azure.com/contoso", "My Project", "web app"),
  },
  {
    id: "legacy",
    host: "Azure DevOps",
    url: azureUrl("https://fabrikam.visualstudio.com", "Ops", "tools"),
  },
];

const find = (url: string) => {
  const { repo, pr } = findPull(url, repos);
  return { id: repo.id, pr };
};

const failsWith = (url: string, status: number, message: RegExp) =>
  assert.throws(
    () => findPull(url, repos),
    (e: Error & { status?: number }) => {
      assert.equal(e.status, status);
      assert.match(e.message, message);
      return true;
    },
  );

test("a GitHub pull request link", () => {
  assert.deepEqual(find("https://github.com/acme/widgets/pull/15"), {
    id: "gh",
    pr: 15,
  });
  // Case, a trailing slash and surrounding space do not matter.
  assert.deepEqual(find("  https://GitHub.com/Acme/Widgets/pull/15/ "), {
    id: "gh",
    pr: 15,
  });
  // Pasted without the scheme.
  assert.deepEqual(find("github.com/acme/widgets/pull/15"), {
    id: "gh",
    pr: 15,
  });
});

test("a GitHub link with /files, a query string and a hash", () => {
  assert.deepEqual(
    find(
      "https://github.com/acme/widgets/pull/15/files?diff=split&w=1#diff-abc",
    ),
    { id: "gh", pr: 15 },
  );
  assert.deepEqual(
    find("https://github.com/acme/widgets/pull/15/commits/0a1b2c3"),
    { id: "gh", pr: 15 },
  );
});

test("a GitHub Enterprise path prefix, and a repository named pull", () => {
  assert.deepEqual(find("http://127.0.0.1:4100/web/acme/pull/pull/7"), {
    id: "ghe",
    pr: 7,
  });
});

test("an Azure DevOps link on dev.azure.com", () => {
  assert.deepEqual(
    find("https://dev.azure.com/contoso/Platform/_git/api/pullrequest/42"),
    { id: "az", pr: 42 },
  );
  assert.deepEqual(
    find(
      "https://dev.azure.com/Contoso/platform/_git/API/pullrequest/42?_a=files&path=/src/x.ts",
    ),
    { id: "az", pr: 42 },
  );
});

test("Azure DevOps links in the legacy visualstudio.com form, both ways", () => {
  // A legacy link against a repository added as dev.azure.com/<org>.
  assert.deepEqual(
    find("https://contoso.visualstudio.com/Platform/_git/api/pullrequest/42"),
    { id: "az", pr: 42 },
  );
  assert.deepEqual(
    find(
      "https://contoso.visualstudio.com/DefaultCollection/Platform/_git/api/pullrequest/42",
    ),
    { id: "az", pr: 42 },
  );
  // A dev.azure.com link against a repository added in the legacy form.
  assert.deepEqual(
    find("https://dev.azure.com/fabrikam/Ops/_git/tools/pullrequest/3"),
    { id: "legacy", pr: 3 },
  );
});

test("an Azure DevOps project and repository with spaces, encoded or literal", () => {
  assert.deepEqual(
    find(
      "https://dev.azure.com/contoso/My%20Project/_git/web%20app/pullrequest/9",
    ),
    { id: "space", pr: 9 },
  );
  assert.deepEqual(
    find("https://dev.azure.com/contoso/My Project/_git/web app/pullrequest/9"),
    { id: "space", pr: 9 },
  );
});

test("text that is not a pull request link is a 400", () => {
  for (const text of [
    "",
    "not a link",
    "https://github.com/acme/widgets",
    "https://github.com/acme/widgets/issues/15",
    "https://github.com/acme/widgets/pull/new",
    "https://github.com/acme/widgets/pull/0",
    "https://dev.azure.com/contoso/Platform/_git/api",
    "ftp://github.com/acme/widgets/pull/15",
  ])
    failsWith(text, 400, /GitHub or Azure DevOps pull request URL/);
});

test("a pull request in a repository that is not added is a 404 naming it", () => {
  failsWith(
    "https://github.com/someone/else/pull/3",
    404,
    /^someone\/else isn't added to DiffBadger\. Add it under Repositories\.$/,
  );
  // An Azure DevOps link to a GitHub-shaped path of an added repository
  // still does not match it.
  failsWith(
    "https://github.com/acme/widgets/pullrequest/15",
    400,
    /pull request URL/,
  );
  failsWith(
    "https://dev.azure.com/contoso/Other%20Team/_git/site/pullrequest/5",
    404,
    /^contoso\/Other Team\/site isn't added/,
  );
});
