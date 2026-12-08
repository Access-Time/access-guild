import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
  type BoardClient,
  BoardRefusal,
  type RepositoryGrant,
} from "@access-guild/agent-worker/board-client";
import { type BoardFake, startBoardFake } from "@access-guild/agent-worker/testing/board-fake";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SourceUnavailable } from "../requirements/public-page.ts";
import { hubRepositorySource } from "./repository-access.ts";
import { RepositoryAccessRefused } from "./repository-workspace.ts";

const HEAD = "a".repeat(40);
let server: Server;
let url: string;
let routes: Record<string, { status: number; body: unknown }>;
let seen: { path: string; authorization: string; body: string }[];
let fake: BoardFake;
let machineKey: string;
let board: BoardClient;
let taskId: string;
let epoch: number;

beforeEach(async () => {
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
    res.writeHead(500, { "content-type": "application/json" });
    res.end("{}");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  fake = startBoardFake();
  machineKey = fake.machineKey("reviewer-machine", "reviewer");
  board = fake.client(machineKey);
  taskId = fake.admit("review");
  const claim = await board.claim({ taskId, leaseMs: 300_000, deadlineMs: 20 * 60_000 });
  if (claim.status !== "claimed") throw new Error(`the fake answered ${claim.status}`);
  epoch = claim.epoch;
});

afterEach(async () => {
  vi.restoreAllMocks();
  fake.close();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const grantOf = (
  token: string,
  permissions: Record<string, "read"> = { contents: "read" },
): RepositoryGrant => ({
  token,
  expiresAt: new Date(Date.now() + 3600_000).toISOString(),
  repository: { id: 1001, fullName: "acme/web", cloneUrl: "https://github.com/acme/web.git" },
  permissions,
  apiUrl: url,
});

const grants = (token: string, permissions?: Record<string, "read">) =>
  fake.grantRepositoryAccess(() => grantOf(token, permissions));

const OTHER_REPOSITORY = {
  id: 9,
  fullName: "acme/other",
  cloneUrl: "https://github.com/acme/other.git",
};

const refuses = (code: BoardRefusal["code"], reason: string) =>
  fake.grantRepositoryAccess(() => {
    throw new BoardRefusal(code, reason);
  });

const source = () =>
  hubRepositorySource({
    board,
    task: { taskId, epoch },
    repository: { id: 1001, fullName: "acme/web" },
    headSha: HEAD,
    signal: AbortSignal.timeout(5_000),
  });

const failureOf = (from = source()) =>
  from.remote({ refresh: false }).catch((error: unknown) => error);

describe("repository access from the hub", () => {
  it("asks the hub's repositoryAccess for the held task and epoch and returns the granted remote", async () => {
    grants("ghs_one");
    const remote = await source().remote({ refresh: false });

    expect(remote).toEqual({ url: "https://github.com/acme/web.git", token: "ghs_one" });
    expect(fake.calls("repositoryAccess").map((call) => call.input)).toEqual([{ taskId, epoch }]);
  });

  it("asks the hub again only for a refreshed remote", async () => {
    grants("ghs_one");
    const from = source();
    await from.remote({ refresh: false });
    await from.remote({ refresh: false });
    grants("ghs_two");

    expect(await from.remote({ refresh: true })).toMatchObject({ token: "ghs_two" });
    expect(fake.calls("repositoryAccess")).toHaveLength(2);
  });

  it("refuses a grant for another repository than the task's", async () => {
    fake.grantRepositoryAccess(() => ({ ...grantOf("ghs_other"), repository: OTHER_REPOSITORY }));
    const refused = await failureOf();
    expect(refused).toBeInstanceOf(RepositoryAccessRefused);
    expect((refused as Error).message).toMatch(/another repository/);
  });

  it("reports the hub's repository-refused as refused repository access, with the hub's reason", async () => {
    refuses("repository-refused", "the App installation lacks Contents read");
    const refused = await failureOf();
    expect(refused).toBeInstanceOf(RepositoryAccessRefused);
    expect((refused as Error).message).toBe("the App installation lacks Contents read");
  });

  it.each([
    ["hub-misconfigured", "GITHUB_APP_PRIVATE_KEY is not set"],
    ["github-unavailable", "GitHub did not answer"],
  ] as const)("passes the hub's %s refusal to the worker unchanged", async (code, reason) => {
    refuses(code, reason);
    const refused = await failureOf();
    expect(refused).toBeInstanceOf(BoardRefusal);
    expect(refused).toMatchObject({ code, reason });
  });

  it("passes claim-lost to the worker when the task is no longer held", async () => {
    grants("ghs_late");
    fake.cancel(taskId);
    expect(await failureOf()).toMatchObject({ name: "BoardRefusal", code: "claim-lost" });
  });

  it("passes key-refused to the worker when the machine key is revoked", async () => {
    grants("ghs_revoked");
    fake.revoke(machineKey);
    expect(await failureOf()).toMatchObject({ name: "BoardRefusal", code: "key-refused" });
  });

  it("passes a hub that did not answer to the worker as a transient error", async () => {
    grants("ghs_lost");
    fake.fault("repositoryAccess", "unreachable");
    const lost = await failureOf();
    expect(lost).toBeInstanceOf(Error);
    expect(lost).not.toBeInstanceOf(RepositoryAccessRefused);
    expect(lost).not.toBeInstanceOf(BoardRefusal);
  });

  it("never logs the granted token or puts it in an error", async () => {
    const output = vi.fn();
    for (const method of ["log", "info", "warn", "error", "debug"] as const) {
      vi.spyOn(console, method).mockImplementation(output);
    }
    const token = "ghs_secret_token_for_tests_0123456789";
    grants(token, { contents: "read", issues: "read", checks: "read" });
    routes["/repos/acme/web/issues/404"] = { status: 404, body: { message: "Not Found" } };
    const from = source();
    await from.remote({ refresh: false });
    const missing = await from.github?.issue(404).catch((error: unknown) => error);
    await from.ci?.();
    fake.grantRepositoryAccess(() => ({ ...grantOf(token), repository: OTHER_REPOSITORY }));
    const refused = await from.remote({ refresh: true }).catch((error: unknown) => error);

    expect(String((missing as Error).message)).not.toContain(token);
    expect(String((refused as Error).message)).not.toContain(token);
    expect(JSON.stringify(output.mock.calls)).not.toContain(token);
  });

  it("reads existing CI results with the granted capability when the installation allows it", async () => {
    grants("ghs_ci", { contents: "read", checks: "read", statuses: "read" });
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
    grants("ghs_noci");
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
    grants("ghs_req", { contents: "read", issues: "read", pull_requests: "read" });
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
    expect(fake.calls("repositoryAccess")).toHaveLength(1);
  });

  it("says a source is unavailable when the installation does not grant its read, without asking GitHub", async () => {
    grants("ghs_min");
    const github = source().github;
    await expect(github?.issue(7)).rejects.toThrow(/Issues read/);
    await expect(github?.pullRequest(12)).rejects.toThrow(/Pull requests read/);
    expect(seen.filter((call) => call.path.startsWith("/repos/"))).toEqual([]);
  });

  it("says a missing issue or file is unavailable, and a directory is not a requirement file", async () => {
    grants("ghs_req", { contents: "read", issues: "read" });
    routes["/repos/acme/web/issues/404"] = { status: 404, body: { message: "Not Found" } };
    routes["/repos/acme/web/contents/docs?ref=main"] = { status: 200, body: [{ type: "file" }] };
    const github = source().github;

    await expect(github?.issue(404)).rejects.toBeInstanceOf(SourceUnavailable);
    await expect(github?.file("docs", "main")).rejects.toThrow(/directory|not a file/);
    await expect(github?.file("absent.md", "main")).rejects.toBeInstanceOf(Error);
  });
});
