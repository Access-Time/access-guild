import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { bridgeRepositorySource, RepositoryAccessUnconfigured } from "./repository-access.ts";
import { RepositoryAccessRefused } from "./repository-workspace.ts";

const KEY = "reviewer-access-key-for-tests-0123456789abcdef";
const HEAD = "a".repeat(40);
let server: Server;
let url: string;
let keyFile: string;
let answers: { status: number; body: unknown }[];
let seen: { path: string; authorization: string; body: string }[];

beforeEach(async () => {
  answers = [];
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

  it("reports a refused key or missing App permission as refused access, and a missing setting as unconfigured", async () => {
    answers.push({
      status: 401,
      body: { outcome: "rejected", reason: "missing or wrong reviewer access key" },
    });
    await expect(source().remote({ refresh: false })).rejects.toBeInstanceOf(
      RepositoryAccessRefused,
    );
    answers.push({
      status: 403,
      body: { outcome: "rejected", reason: "the App installation lacks Contents read" },
    });
    await expect(source().remote({ refresh: false })).rejects.toThrow(/Contents read/);

    await expect(source({ bridgeUrl: "" }).remote({ refresh: false })).rejects.toBeInstanceOf(
      RepositoryAccessUnconfigured,
    );
    await expect(
      source({ keyFile: join(tmpdir(), "absent-bridge-key") }).remote({ refresh: false }),
    ).rejects.toBeInstanceOf(RepositoryAccessUnconfigured);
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
