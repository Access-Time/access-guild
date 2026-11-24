import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SourceUnavailable } from "./public-page.ts";
import { bridgeRepositorySource, RepositoryAccessUnconfigured } from "./repository-access.ts";
import { RepositoryAccessRefused } from "./repository-workspace.ts";

const KEY = "reviewer-access-key-for-tests-0123456789abcdef";
const HEAD = "a".repeat(40);
let server: Server;
let url: string;
let keyFile: string;
let answers: { status: number; body: unknown }[];
let routes: Record<string, { status: number; body: unknown }>;
let seen: { path: string; authorization: string; body: string }[];

beforeEach(async () => {
  answers = [];
  routes = {};
  seen = [];
  server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    seen.push({
      path: req.url ?? "",
      authorization: req.headers.authorization ?? "",
      body: Buffer.concat(chunks).toString(),
    });
    const path = req.url ?? "";
    const routed = routes[path];
    if (routed) {
      res.writeHead(routed.status, { "content-type": "application/json" });
      res.end(JSON.stringify(routed.body));
      return;
    }
    if (path.includes("/check-runs")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          total_count: 2,
          check_runs: [
            { name: "build", status: "completed", conclusion: "success" },
            { name: "lint", status: "completed", conclusion: "failure" },
          ],
        }),
      );
      return;
    }
    if (path.endsWith("/status")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({ state: "pending", statuses: [{ context: "deploy", state: "pending" }] }),
      );
      return;
    }
    const answer = answers.shift() ?? { status: 500, body: {} };
    res.writeHead(answer.status, { "content-type": "application/json" });
    res.end(JSON.stringify(answer.body));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  keyFile = join(mkdtempSync(join(tmpdir(), "bridge-key-")), "bridge-key");
  writeFileSync(keyFile, `${KEY}\n`);
});

afterEach(() => new Promise<void>((resolve) => server.close(() => resolve())));

const grant = (token: string, permissions: Record<string, string> = { contents: "read" }) => ({
  status: 200,
  body: {
    token,
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    repository: { id: 1001, fullName: "acme/web", cloneUrl: "https://github.com/acme/web.git" },
    permissions,
    apiUrl: url,
  },
});

const source = (overrides: Partial<Parameters<typeof bridgeRepositorySource>[0]> = {}) =>
  bridgeRepositorySource({
    bridgeUrl: `${url}/api/github/repository-access`,
    keyFile,
    taskId: "812",
    repository: { id: 1001, fullName: "acme/web" },
    headSha: HEAD,
    signal: AbortSignal.timeout(5_000),
    ...overrides,
  });

describe("repository access from the bridge", () => {
  it("asks the bridge for the task's repository with the reviewer access key and returns its remote", async () => {
    answers.push(grant("ghs_one"));
    const remote = await source().remote({ refresh: false });

    expect(remote).toEqual({ url: "https://github.com/acme/web.git", token: "ghs_one" });
    expect(seen[0]).toMatchObject({
      path: "/api/github/repository-access",
      authorization: `Bearer ${KEY}`,
      body: JSON.stringify({ taskId: "812" }),
    });
  });

  it("refuses a grant for another repository than the task's", async () => {
    answers.push({
      ...grant("ghs_other"),
      body: {
        ...grant("ghs_other").body,
        repository: {
          id: 9,
          fullName: "acme/other",
          cloneUrl: "https://github.com/acme/other.git",
        },
      },
    });
    await expect(source().remote({ refresh: false })).rejects.toThrow(/another repository/);
  });

  it("reports a key the bridge rejects or a missing setting as unconfigured access, naming the fix", async () => {
    answers.push({
      status: 401,
      body: { outcome: "rejected", reason: "missing or wrong reviewer access key" },
    });
    const rejected = await source()
      .remote({ refresh: false })
      .catch((error: unknown) => error);
    expect(rejected).toBeInstanceOf(RepositoryAccessUnconfigured);
    expect((rejected as Error).message).toMatch(/REVIEWER_ACCESS_KEY.*bridge-access/);
    expect((rejected as Error).message).not.toContain(KEY);

    // The bridge's own setup is broken (App key rejected, REVIEWER_ACCESS_KEY unset): every task
    // would fail alike, so the reviewer stops instead of spending each task's budget.
    answers.push({
      status: 500,
      body: { outcome: "failed", reason: "bridge misconfigured: REVIEWER_ACCESS_KEY is unset" },
    });
    const misconfigured = await source()
      .remote({ refresh: false })
      .catch((error: unknown) => error);
    expect(misconfigured).toBeInstanceOf(RepositoryAccessUnconfigured);
    expect((misconfigured as Error).message).toMatch(/bridge misconfigured.*REVIEWER_ACCESS_KEY/);

    await expect(source({ bridgeUrl: "" }).remote({ refresh: false })).rejects.toBeInstanceOf(
      RepositoryAccessUnconfigured,
    );
    await expect(
      source({ keyFile: join(tmpdir(), "absent-bridge-key") }).remote({ refresh: false }),
    ).rejects.toBeInstanceOf(RepositoryAccessUnconfigured);
  });

  it("reports the bridge refusing this task's repository as refused access, with its reason", async () => {
    for (const [status, reason] of [
      [403, "the App installation lacks Contents read"],
      [403, "acme/web is not an enabled repository"],
      [
        403,
        "the App installation cannot reach the repository (not installed, uninstalled or not selected)",
      ],
      [403, "not a review task this bridge admitted"],
      [404, "no such review task"],
    ] as const) {
      answers.push({ status, body: { outcome: "rejected", reason } });
      const refused = await source()
        .remote({ refresh: false })
        .catch((error: unknown) => error);
      expect(refused).toBeInstanceOf(RepositoryAccessRefused);
      expect((refused as Error).message).toContain(reason);
    }
  });

  it("treats an unavailable bridge or a task no longer held as transient", async () => {
    answers.push({ status: 503, body: { outcome: "failed", reason: "GitHub unavailable" } });
    const unavailable = await source()
      .remote({ refresh: false })
      .catch((error: unknown) => error);
    expect(unavailable).toBeInstanceOf(Error);
    expect(unavailable).not.toBeInstanceOf(RepositoryAccessRefused);
    expect(unavailable).not.toBeInstanceOf(RepositoryAccessUnconfigured);
  });

  it("reads existing CI results with the granted capability when the installation allows it", async () => {
    answers.push(grant("ghs_ci", { contents: "read", checks: "read", statuses: "read" }));
    const from = source();
    await from.remote({ refresh: false });
    const { ci } = (await from.ci?.()) ?? { ci: null };

    expect(ci?.checks).toEqual([
      { name: "build", status: "completed", conclusion: "success" },
      { name: "lint", status: "completed", conclusion: "failure" },
      { name: "deploy", status: "pending", conclusion: null },
    ]);
    expect(ci?.summary).toMatch(/2 check runs.*1 commit status/);
    const ciCalls = seen.filter((call) => call.path.includes("/commits/"));
    expect(ciCalls.map((call) => call.path)).toEqual([
      `/repos/acme/web/commits/${HEAD}/check-runs?per_page=100`,
      `/repos/acme/web/commits/${HEAD}/status`,
    ]);
    expect(ciCalls.every((call) => call.authorization === "Bearer ghs_ci")).toBe(true);
  });

  it("says why CI results are unavailable when the installation cannot read checks", async () => {
    answers.push(grant("ghs_noci"));
    const from = source();
    await from.remote({ refresh: false });
    const result = await from.ci?.();
    expect(result?.ci).toBeNull();
    expect(result?.unavailable).toMatch(/Checks|statuses/);
  });
});

describe("requirement sources read with the repository access grant", () => {
  const ISSUE = {
    title: "Refund window",
    body: "Refunds are refused more than 30 days after capture.",
    state: "open",
    updated_at: "2026-11-20T09:00:00Z",
    html_url: "https://github.com/acme/web/issues/7",
  };

  it("reads an issue with its comments, the PR description and a file at a ref, all with the grant's token", async () => {
    answers.push(grant("ghs_req", { contents: "read", issues: "read", pull_requests: "read" }));
    routes["/repos/acme/web/issues/7"] = { status: 200, body: ISSUE };
    routes["/repos/acme/web/issues/7/comments?per_page=30"] = {
      status: 200,
      body: [
        {
          user: { login: "pm" },
          body: "Clarified: 30 calendar days.",
          created_at: "2026-11-21T09:00:00Z",
        },
      ],
    };
    routes["/repos/acme/web/pulls/12"] = {
      status: 200,
      body: { title: "Refund window", body: "Closes #7", updated_at: "2026-11-22T09:00:00Z" },
    };
    routes["/repos/acme/web/contents/docs/spec.md?ref=main"] = {
      status: 200,
      body: {
        type: "file",
        encoding: "base64",
        sha: "f".repeat(40),
        content: Buffer.from("# Spec\n").toString("base64"),
      },
    };
    const github = source().github;

    expect(github?.repository).toBe("acme/web");
    expect(await github?.issue(7)).toEqual({
      title: "Refund window",
      body: ISSUE.body,
      state: "open",
      updatedAt: "2026-11-20T09:00:00Z",
      comments: [
        { author: "pm", body: "Clarified: 30 calendar days.", createdAt: "2026-11-21T09:00:00Z" },
      ],
    });
    expect(await github?.pullRequest(12)).toEqual({
      title: "Refund window",
      body: "Closes #7",
      updatedAt: "2026-11-22T09:00:00Z",
    });
    const file = await github?.file("docs/spec.md", "main");
    expect(file?.content.toString()).toBe("# Spec\n");
    expect(file?.sha).toBe("f".repeat(40));
    const reads = seen.filter((call) => call.path.startsWith("/repos/"));
    expect(reads).toHaveLength(4);
    expect(reads.every((call) => call.authorization === "Bearer ghs_req")).toBe(true);
    expect(seen.filter((call) => call.path === "/api/github/repository-access")).toHaveLength(1);
  });

  it("says a source is unavailable when the installation does not grant its read, without asking GitHub", async () => {
    answers.push(grant("ghs_min"));
    const github = source().github;
    await expect(github?.issue(7)).rejects.toThrow(/Issues read/);
    await expect(github?.pullRequest(12)).rejects.toThrow(/Pull requests read/);
    expect(seen.filter((call) => call.path.startsWith("/repos/"))).toEqual([]);
  });

  it("says a missing issue or file is unavailable, and a directory is not a requirement file", async () => {
    answers.push(grant("ghs_req", { contents: "read", issues: "read" }));
    routes["/repos/acme/web/issues/404"] = { status: 404, body: { message: "Not Found" } };
    routes["/repos/acme/web/contents/docs?ref=main"] = { status: 200, body: [{ type: "file" }] };
    const github = source().github;

    await expect(github?.issue(404)).rejects.toBeInstanceOf(SourceUnavailable);
    await expect(github?.file("docs", "main")).rejects.toThrow(/directory|not a file/);
    await expect(github?.file("absent.md", "main")).rejects.toBeInstanceOf(Error);
  });
});
