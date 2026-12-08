import type { TaskKind } from "@access-guild/contracts/agent-roles";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../../convex/_generated/api.js";
import { type HeldTask, heldTask, MINUTE, storedTask } from "../../testing/board.ts";
import { type GitHubDouble, gitHubDouble } from "../../testing/github-double.ts";
import { connectGitHubDouble, disconnectGitHubDouble } from "../../testing/github-environment.ts";
import { type HubTest, hubTest, machineKeyFor, refusalOf } from "../../testing/hub.ts";
import { seedTask } from "../../testing/tasks.ts";

const NOW = Date.UTC(2026, 11, 6, 12);
const INSTALLATION = 3;
const REPOSITORY_ID = 1;

let github: GitHubDouble;
let logs: string[];

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
  github = gitHubDouble();
  connectGitHubDouble(github);
  logs = [];
  for (const level of ["info", "log", "warn", "error"] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    });
  }
});

afterEach(() => {
  disconnectGitHubDouble();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

async function heldOnGitHub(t: HubTest, kind: TaskKind = "review"): Promise<HeldTask> {
  const held = await heldTask(t, { kind });
  const { request } = await storedTask(t, held.taskId);
  github.addPullRequest({
    owner: "acme",
    repo: "web",
    repositoryId: REPOSITORY_ID,
    number: request.subject.pullRequest.number,
    headSha: request.subject.pullRequest.head.sha,
    baseSha: request.subject.pullRequest.base.sha,
  });
  return held;
}

function repositoryAccess(t: HubTest, held: HeldTask) {
  return t.action(api.repositories.repositoryAccess, {
    machineKey: held.machineKey,
    taskId: held.taskId,
    epoch: held.epoch,
  });
}

function tokenCalls() {
  return github.calls.filter(({ path }) => path.endsWith("/access_tokens"));
}

describe("repository access", () => {
  it("grants the holder a read token for the task's repository", async () => {
    const t = hubTest();
    github.install(INSTALLATION, [REPOSITORY_ID], { contents: "read", metadata: "read" });
    const held = await heldOnGitHub(t);

    const grant = await repositoryAccess(t, held);

    expect(grant).toEqual({
      token: github.mintedTokens[0],
      expiresAt: new Date(NOW + 3600_000).toISOString(),
      repository: {
        id: REPOSITORY_ID,
        fullName: "acme/web",
        cloneUrl: "https://github.com/acme/web.git",
      },
      permissions: { contents: "read", metadata: "read" },
      apiUrl: github.url,
    });
    expect(tokenCalls().map(({ body }) => body)).toEqual([
      { repository_ids: [REPOSITORY_ID], permissions: { contents: "read", metadata: "read" } },
    ]);
  });

  it("narrows permissions to Contents and the optional reads the installation has", async () => {
    const t = hubTest();
    github.install(INSTALLATION, [REPOSITORY_ID], {
      contents: "write",
      metadata: "read",
      pull_requests: "write",
      issues: "read",
      checks: "read",
      statuses: "read",
      administration: "write",
    });
    const held = await heldOnGitHub(t);

    const grant = await repositoryAccess(t, held);

    expect(grant.permissions).toEqual({
      contents: "read",
      metadata: "read",
      pull_requests: "read",
      issues: "read",
      checks: "read",
      statuses: "read",
    });
  });

  it("grants an explainer the repository of the explain task it holds", async () => {
    const t = hubTest();
    github.install(INSTALLATION, [REPOSITORY_ID], { contents: "read" });
    const held = await heldOnGitHub(t, "explain");

    const grant = await repositoryAccess(t, held);

    expect(grant.permissions).toEqual({ contents: "read" });
  });

  it("never stores or logs the token", async () => {
    const t = hubTest();
    github.install(INSTALLATION, [REPOSITORY_ID], { contents: "read" });
    const held = await heldOnGitHub(t);

    const { token } = await repositoryAccess(t, held);

    const stored = await t.run(async (ctx) =>
      JSON.stringify([
        await ctx.db.query("tasks").collect(),
        await ctx.db.query("taskEvents").collect(),
        await ctx.db.query("agents").collect(),
      ]),
    );
    expect(stored).not.toContain(token);
    expect(logs.join("\n")).not.toContain(token);
    expect(logs.join("\n")).not.toContain(held.machineKey);
  });

  describe("holder check", () => {
    it("refuses a machine key that does not hold the task, before asking GitHub", async () => {
      const t = hubTest();
      github.install(INSTALLATION, [REPOSITORY_ID], { contents: "read" });
      const held = await heldOnGitHub(t);
      const other = await machineKeyFor(t, "desktop", "reviewer");

      const refusal = await refusalOf(repositoryAccess(t, { ...held, machineKey: other.key }));

      expect(refusal).toEqual({
        code: "claim-lost",
        reason: "this machine key does not hold the task",
      });
      expect(github.calls).toEqual([]);
    });

    it("refuses a task that is ready, not held", async () => {
      const t = hubTest();
      const { key, agent } = await machineKeyFor(t, "laptop", "reviewer");
      const taskId = await seedTask(t, { kind: "review" });

      const refusal = await refusalOf(
        repositoryAccess(t, { taskId, machineKey: key, agent, epoch: 0, until: 0 }),
      );

      expect(refusal.code).toBe("claim-lost");
      expect(github.calls).toEqual([]);
    });

    it("refuses after the lease ran out", async () => {
      const t = hubTest();
      github.install(INSTALLATION, [REPOSITORY_ID], { contents: "read" });
      const held = await heldOnGitHub(t);
      vi.advanceTimersByTime(held.until - Date.now() + MINUTE);

      const refusal = await refusalOf(repositoryAccess(t, held));

      expect(refusal).toEqual({ code: "claim-lost", reason: "the lease ran out" });
      expect(github.calls).toEqual([]);
    });

    it("refuses a key whose role does not work the task's kind", async () => {
      const t = hubTest();
      const held = await heldOnGitHub(t);
      const explainer = await machineKeyFor(t, "laptop", "explainer");

      const refusal = await refusalOf(repositoryAccess(t, { ...held, machineKey: explainer.key }));

      expect(refusal).toEqual({
        code: "role-refused",
        reason: "the explainer role does not work review tasks",
      });
    });
  });

  describe("refusals", () => {
    it("answers repository-refused for a repository that is not allowed", async () => {
      const t = hubTest();
      connectGitHubDouble(github, { GITHUB_ALLOWED_REPOSITORIES: "acme/other" });
      github.install(INSTALLATION, [REPOSITORY_ID], { contents: "read" });
      const held = await heldOnGitHub(t);

      const refusal = await refusalOf(repositoryAccess(t, held));

      expect(refusal).toEqual({
        code: "repository-refused",
        reason: "acme/web is not an enabled repository",
      });
      expect(github.mintedTokens).toEqual([]);
    });

    it("answers repository-refused when the App installation cannot reach the repository", async () => {
      const t = hubTest();
      const held = await heldOnGitHub(t);

      const refusal = await refusalOf(repositoryAccess(t, held));

      expect(refusal.code).toBe("repository-refused");
      expect(refusal.reason).toContain("cannot reach the repository");
    });

    it("answers repository-refused, naming Contents, when the installation lacks it", async () => {
      const t = hubTest();
      github.install(INSTALLATION, [REPOSITORY_ID], { metadata: "read", pull_requests: "read" });
      const held = await heldOnGitHub(t);

      const refusal = await refusalOf(repositoryAccess(t, held));

      expect(refusal.code).toBe("repository-refused");
      expect(refusal.reason).toMatch(/Contents/);
      expect(github.mintedTokens).toEqual([]);
    });

    it("answers hub-misconfigured, naming a missing setting but not its value", async () => {
      const t = hubTest();
      connectGitHubDouble(github, { GITHUB_APP_PRIVATE_KEY: undefined });
      const held = await heldOnGitHub(t);

      const refusal = await refusalOf(repositoryAccess(t, held));

      expect(refusal).toEqual({
        code: "hub-misconfigured",
        reason: "GITHUB_APP_PRIVATE_KEY is not set",
      });
    });

    it("answers hub-misconfigured when GitHub rejects the App credentials", async () => {
      const t = hubTest();
      connectGitHubDouble(github, { GITHUB_APP_ID: "1" });
      github.install(INSTALLATION, [REPOSITORY_ID], { contents: "read" });
      const held = await heldOnGitHub(t);

      const refusal = await refusalOf(repositoryAccess(t, held));

      expect(refusal).toEqual({
        code: "hub-misconfigured",
        reason: "GitHub rejected the App credentials.",
      });
    });

    it("answers github-unavailable when GitHub does not answer", async () => {
      const t = hubTest();
      github.install(INSTALLATION, [REPOSITORY_ID], { contents: "read" });
      github.outage = 503;
      const held = await heldOnGitHub(t);

      const refusal = await refusalOf(repositoryAccess(t, held));

      expect(refusal.code).toBe("github-unavailable");
      expect(refusal.reason).toContain("503");
    });
  });
});
