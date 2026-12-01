import { parseReviewTaskText } from "@access-guild/contracts";
import { type Board, BoardError, board } from "@vercel/board";
import { local } from "@vercel/board/backend-local";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { BridgeConfig, ReviewTaskBoard } from "./admission.ts";
import { createReconcileHandler, type ReconcileOptions } from "./reconcile.ts";
import { delivery, pullRequestEvent, WEBHOOK_SECRET } from "./test-support/deliveries.ts";
import {
  type GitHubDouble,
  type PullRequestFixture,
  startGitHubDouble,
} from "./test-support/github-double.ts";
import { seedEarlierReviews } from "./test-support/review-tasks.ts";
import { createWebhookHandler } from "./webhook.ts";

const CHANNEL = "review";
const SECRET = "cron-secret-for-tests-0123456789";
const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);
const WEB = { owner: "acme", repo: "web", repositoryId: 1001 };
const API = { owner: "acme", repo: "api", repositoryId: 1002 };
const NEXT = "c".repeat(40);
const OPENED: PullRequestFixture = { ...WEB, number: 12, headSha: HEAD, baseSha: BASE };

let github: GitHubDouble;
let team: Board;
let logs: Record<string, unknown>[];

beforeEach(async () => {
  logs = [];
  github = await startGitHubDouble();
  github.install(77, [WEB.repositoryId]);
  team = board({ backend: local({ memory: true }) });
});

afterEach(async () => {
  await github.close();
});

function config(overrides: Partial<BridgeConfig> = {}): BridgeConfig {
  return {
    webhookSecret: WEBHOOK_SECRET,
    appId: github.appId,
    privateKey: github.privateKey,
    allowedRepositories: ["acme/web"],
    reviewChannel: CHANNEL,
    githubApiUrl: github.url,
    scheduledRunSecret: SECRET,
    ...overrides,
  };
}

function reconciler(overrides: Partial<ReconcileOptions> = {}) {
  return createReconcileHandler({
    config: () => config(),
    board: team.as("github-bridge"),
    log: (entry) => logs.push(entry),
    ...overrides,
  });
}

/** A reconciliation run as Vercel's scheduler invokes it: GET with the project's `CRON_SECRET`. */
function scheduledRun(
  options: { authorization?: string | null; from?: number; method?: string } = {},
) {
  const headers = new Headers({
    "user-agent": "vercel-cron/1.0",
    "x-vercel-cron-schedule": "*/5 * * * *",
  });
  const authorization =
    options.authorization === undefined ? `Bearer ${SECRET}` : options.authorization;
  if (authorization !== null) headers.set("authorization", authorization);
  const query = options.from === undefined ? "" : `?from=${options.from}`;
  return new Request(`https://bridge.test/api/github/reconcile${query}`, {
    method: options.method ?? "GET",
    headers,
  });
}

/** The same run started by the operator, for enabling or recovering the bridge. */
function operatorRun(from?: number) {
  const query = from === undefined ? "" : `?from=${from}`;
  return new Request(`https://bridge.test/api/github/reconcile${query}`, {
    method: "POST",
    headers: { authorization: `Bearer ${SECRET}` },
  });
}

/** GitHub's own delivery of an event, reaching the bridge's webhook route. */
async function delivered(event: Record<string, unknown>) {
  const response = await createWebhookHandler({
    config: () => config(),
    board: team.as("github-bridge"),
    log: () => {},
  })(delivery(event));
  expect(response.status).toBeLessThan(300);
}

async function tasksFor(head: string) {
  return (await reviewTasks()).filter((task) => task.labels?.head === head);
}

async function reviewTasks() {
  const found = [];
  let after: string | undefined;
  for (;;) {
    const { tasks, cursor } = await team.tasks.list({
      channel: CHANNEL,
      state: "all",
      limit: 100,
      ...(after === undefined ? {} : { after }),
    });
    found.push(...tasks.map((task) => task.message));
    if (tasks.length < 100) return found;
    after = cursor;
  }
}

interface RunReport {
  outcome: string;
  pullRequests: { repository: string; pr: number; outcome: string; taskId?: string }[];
  repositories: { repository: string; outcome: string; reason?: string }[];
}

describe("recovering missed PR intake", () => {
  it("admits an open PR whose opening was never delivered, once", async () => {
    github.addPullRequest(OPENED);

    const first = await reconciler()(scheduledRun());

    expect(first.status).toBe(200);
    const [task] = await reviewTasks();
    expect(task?.task).toMatchObject({
      state: "ready",
      by: expect.stringMatching(/github-bridge/),
    });
    expect(task?.labels).toMatchObject({
      kind: "review",
      repository: "acme/web",
      pr: "12",
      head: HEAD,
      trigger: "automatic",
    });
    const request = parseReviewTaskText(task?.text ?? "");
    expect(request.requestId).toBe(`github:1001:pr:12:head:${HEAD}:automatic`);
    expect(request.source).toMatchObject({
      kind: "github-reconciliation",
      run: "scheduled",
      installationId: 77,
    });
    expect(((await first.json()) as RunReport).pullRequests).toEqual([
      expect.objectContaining({ repository: "acme/web", pr: 12, outcome: "admitted" }),
    ]);

    const again = await reconciler()(operatorRun());

    expect(again.status).toBe(200);
    expect(((await again.json()) as RunReport).pullRequests).toEqual([
      expect.objectContaining({ pr: 12, outcome: "current", taskId: task?.id }),
    ]);
    expect(await reviewTasks()).toHaveLength(1);
  });

  it("admits a draft PR whose readiness was never delivered", async () => {
    github.addPullRequest({ ...OPENED, draft: true });
    await delivered(pullRequestEvent({ ...OPENED, draft: true }));
    expect(((await (await reconciler()(scheduledRun())).json()) as RunReport).pullRequests).toEqual(
      [expect.objectContaining({ outcome: "current", reason: "draft deferred until ready" })],
    );
    expect(await reviewTasks()).toEqual([]);

    github.addPullRequest(OPENED); // marked ready; the ready_for_review delivery is lost

    const response = await reconciler()(scheduledRun());

    expect(response.status).toBe(200);
    expect(await tasksFor(HEAD)).toEqual([
      expect.objectContaining({ task: expect.objectContaining({ state: "ready" }) }),
    ]);
  });

  it("follows a head update whose delivery was lost and supersedes the older head's work", async () => {
    github.addPullRequest(OPENED);
    await delivered(pullRequestEvent(OPENED));
    github.addPullRequest({ ...OPENED, headSha: NEXT }); // pushed; synchronize never arrives

    const response = await reconciler()(scheduledRun());

    expect(response.status).toBe(200);
    const [older] = await tasksFor(HEAD);
    expect(older?.task?.state).toBe("canceled");
    expect(older?.labels?.["superseded-by"]).toBe(NEXT);
    const [current] = await tasksFor(NEXT);
    expect(current?.task?.state).toBe("ready");
    expect(parseReviewTaskText(current?.text ?? "").pullRequest.head.sha).toBe(NEXT);

    await reconciler()(scheduledRun());
    expect(await reviewTasks()).toHaveLength(2);
    expect((await tasksFor(HEAD))[0]?.task?.state).toBe("canceled");
  });

  it("leaves claimed and completed work for the current head alone", async () => {
    const CLAIMED = { ...OPENED, number: 13 };
    const DONE = { ...OPENED, number: 14 };
    for (const pr of [CLAIMED, DONE]) {
      github.addPullRequest(pr);
      await delivered(pullRequestEvent(pr));
    }
    const reviewer = team.as("reviewer");
    const from = [(await team.as("github-bridge").me()).actor];
    const claimed = await reviewer.tasks.claim({ channel: CHANNEL, from, label: { pr: "13" } });
    const done = await reviewer.tasks.claim({ channel: CHANNEL, from, label: { pr: "14" } });
    await done?.complete("verdict PASS");

    const response = await reconciler()(scheduledRun());

    expect(response.status).toBe(200);
    expect(((await response.json()) as RunReport).pullRequests.map((pr) => pr.outcome)).toEqual([
      "current",
      "current",
    ]);
    const tasks = await reviewTasks();
    expect(tasks).toHaveLength(2);
    expect(tasks.find((task) => task.id === claimed?.task.id)?.task?.state).toBe("claimed");
    expect(tasks.find((task) => task.id === done?.task.id)?.task).toMatchObject({
      state: "completed",
      result: "verdict PASS",
    });
    await expect(claimed?.renew()).resolves.toBeDefined();
  });

  it("never retries a failed review: only reopening the PR does", async () => {
    github.addPullRequest(OPENED);
    await delivered(pullRequestEvent(OPENED));
    const from = [(await team.as("github-bridge").me()).actor];
    const failed = await team.as("reviewer").tasks.claim({ channel: CHANNEL, from });
    await failed?.fail("review attempts exhausted");

    const response = await reconciler()(scheduledRun());

    expect(response.status).toBe(200);
    expect(((await response.json()) as RunReport).pullRequests).toMatchObject([
      { outcome: "current", taskId: failed?.task.id },
    ]);
    const tasks = await reviewTasks();
    expect(tasks).toHaveLength(1);
    expect(tasks[0]?.task?.state).toBe("failed");
  });

  it("never revives the canceled task of a head that returned after it was superseded", async () => {
    github.addPullRequest(OPENED);
    await delivered(pullRequestEvent(OPENED));
    github.addPullRequest({ ...OPENED, headSha: NEXT });
    await delivered(pullRequestEvent(OPENED, { action: "synchronize" }));
    github.addPullRequest(OPENED); // force-pushed back; that delivery is lost

    const response = await reconciler()(scheduledRun());

    expect(response.status).toBe(200);
    expect(((await response.json()) as RunReport).pullRequests).toEqual([
      expect.objectContaining({ outcome: "ignored" }),
    ]);
    expect((await tasksFor(HEAD)).map((task) => task.task?.state)).toEqual(["canceled"]);
    expect((await tasksFor(NEXT))[0]?.labels?.["superseded-by"]).toBe(HEAD);
  });
});

/**
 * The bridge's Board handle with task creation failing for chosen PRs: before reaching Board
 * (outage), after Board stored the task (lost acknowledgement), or never answering.
 */
function faultyBoard(
  fault: "outage" | "lost-acknowledgement" | "no-answer",
  prs: readonly string[],
): ReviewTaskBoard {
  const real = team.as("github-bridge");
  return {
    me: () => real.me(),
    label: (id, change) => real.label(id, change),
    tasks: {
      list: (query) => real.tasks.list(query),
      cancel: (id, reason) => real.tasks.cancel(id, reason),
      async create(channel, input) {
        if (!prs.includes(input.labels?.pr ?? "")) return real.tasks.create(channel, input);
        if (fault === "outage") throw new BoardError("unreachable", "Board didn't answer", 502);
        await real.tasks.create(channel, input);
        if (fault === "lost-acknowledgement") {
          throw new BoardError("unreachable", "connection reset", 502);
        }
        return new Promise(() => {});
      },
    },
  };
}

describe("partial failures leave recoverable state", () => {
  it("keeps going past a Board outage for one PR and admits it on the next run", async () => {
    for (const number of [1, 2, 3]) github.addPullRequest({ ...OPENED, number });

    const failed = await reconciler({ board: faultyBoard("outage", ["2"]) })(scheduledRun());

    expect(failed.status).toBe(503);
    const report = (await failed.json()) as RunReport;
    expect(report.outcome).toBe("failed");
    expect(report.pullRequests.map((pr) => [pr.pr, pr.outcome])).toEqual([
      [1, "admitted"],
      [2, "failed"],
      [3, "admitted"],
    ]);
    expect(report.pullRequests[1]).toMatchObject({
      reason: "Board did not confirm the task; the next reconciliation run retries",
      boardError: "unreachable",
    });
    expect(logs).toContainEqual(
      expect.objectContaining({ event: "reconciliation.pull_request", pr: 2, outcome: "failed" }),
    );

    const retried = await reconciler()(scheduledRun());

    expect(retried.status).toBe(200);
    expect(((await retried.json()) as RunReport).pullRequests.map((pr) => pr.outcome)).toEqual([
      "current",
      "admitted",
      "current",
    ]);
    expect(await reviewTasks()).toHaveLength(3);
  });

  it("converges on the task Board stored when its acknowledgement was lost", async () => {
    github.addPullRequest(OPENED);
    github.addPullRequest({ ...OPENED, headSha: NEXT });
    await delivered(pullRequestEvent(OPENED)); // admitted for NEXT already
    github.addPullRequest({ ...OPENED, number: 13 });

    const failed = await reconciler({ board: faultyBoard("lost-acknowledgement", ["13"]) })(
      scheduledRun(),
    );

    expect(failed.status).toBe(503);
    const [stored] = (await reviewTasks()).filter((task) => task.labels?.pr === "13");
    const retried = await reconciler()(scheduledRun());
    expect(retried.status).toBe(200);
    expect(((await retried.json()) as RunReport).pullRequests).toContainEqual(
      expect.objectContaining({ pr: 13, outcome: "current", taskId: stored?.id }),
    );
    expect((await reviewTasks()).filter((task) => task.labels?.pr === "13")).toHaveLength(1);
  });

  it("abandons a PR Board never answers for within its deadline and reaches the rest", async () => {
    for (const number of [1, 2]) github.addPullRequest({ ...OPENED, number });

    const started = performance.now();
    const failed = await reconciler({
      board: faultyBoard("no-answer", ["1"]),
      admissionDeadlineMs: 300,
    })(scheduledRun());

    expect(performance.now() - started).toBeLessThan(3_000);
    expect(failed.status).toBe(503);
    expect(((await failed.json()) as RunReport).pullRequests).toEqual([
      expect.objectContaining({
        pr: 1,
        outcome: "failed",
        reason: "Board did not confirm the task in time; the next reconciliation run retries",
      }),
      expect.objectContaining({ pr: 2, outcome: "admitted" }),
    ]);
    expect((await (await reconciler()(scheduledRun())).json()) as RunReport).toMatchObject({
      outcome: "reconciled",
    });
    expect(await reviewTasks()).toHaveLength(2);
  });

  it("records a repository GitHub fails to list and still reconciles the others", async () => {
    github.install(77, [WEB.repositoryId, API.repositoryId]);
    github.addPullRequest(OPENED);
    github.addPullRequest({ ...API, number: 3, headSha: NEXT, baseSha: BASE });
    github.fault = (call) => (call.path === "/repos/acme/api/pulls" ? 502 : null);
    const handler = reconciler({
      config: () => config({ allowedRepositories: ["acme/web", "acme/api"] }),
    });

    const failed = await handler(scheduledRun());

    expect(failed.status).toBe(503);
    const report = (await failed.json()) as RunReport;
    expect(report.repositories).toEqual([
      expect.objectContaining({
        repository: "acme/api",
        outcome: "failed",
        reason: expect.stringContaining("GitHub unavailable"),
      }),
      expect.objectContaining({ repository: "acme/web", outcome: "listed" }),
    ]);
    expect(report.pullRequests).toEqual([
      expect.objectContaining({ repository: "acme/web", pr: 12, outcome: "admitted" }),
    ]);

    github.fault = null;
    expect((await handler(scheduledRun())).status).toBe(200);
    expect((await reviewTasks()).map((task) => task.labels?.repository).sort()).toEqual([
      "acme/api",
      "acme/web",
    ]);
  });

  it("records a PR with more review tasks than it reads as failed, naming why", async () => {
    github.addPullRequest(OPENED);
    await seedEarlierReviews(team.as("github-bridge"), OPENED, 499);

    const atLimit = await reconciler()(scheduledRun());

    expect(atLimit.status).toBe(200);
    expect(((await atLimit.json()) as RunReport).pullRequests).toEqual([
      expect.objectContaining({ pr: 12, outcome: "admitted" }),
    ]);

    await seedEarlierReviews(team.as("github-bridge"), OPENED, 1);
    const overLimit = await reconciler()(scheduledRun());

    expect(overLimit.status).toBe(503);
    expect(((await overLimit.json()) as RunReport).pullRequests).toEqual([
      expect.objectContaining({
        pr: 12,
        outcome: "failed",
        status: 503,
        reason:
          "more than 500 review tasks on Board for the PR; only the oldest 500 are read, so newer work cannot be superseded or reconciled",
      }),
    ]);
  }, 30_000);

  it("records a PR whose current state GitHub fails to read and retries it next run", async () => {
    for (const number of [1, 2]) github.addPullRequest({ ...OPENED, number });
    github.fault = (call) => (call.path === "/repos/acme/web/pulls/1" ? 503 : null);

    const failed = await reconciler()(scheduledRun());

    expect(failed.status).toBe(503);
    expect(((await failed.json()) as RunReport).pullRequests).toEqual([
      expect.objectContaining({ pr: 1, outcome: "failed" }),
      expect.objectContaining({ pr: 2, outcome: "admitted" }),
    ]);
    github.fault = null;
    expect((await reconciler()(scheduledRun())).status).toBe(200);
    expect(await reviewTasks()).toHaveLength(2);
  });
});

describe("policy holds during reconciliation", () => {
  it("never lists or admits PRs of a repository the factory does not enable", async () => {
    github.install(77, [WEB.repositoryId, API.repositoryId]);
    github.addPullRequest({ ...API, number: 3, headSha: NEXT, baseSha: BASE });

    const response = await reconciler()(scheduledRun());

    expect(response.status).toBe(200);
    expect(await reviewTasks()).toEqual([]);
    expect(github.calls.some((call) => call.path.startsWith("/repos/acme/api"))).toBe(false);
  });

  it("rejects an enabled repository the App installation no longer reaches", async () => {
    github.install(78, [API.repositoryId]);
    github.addPullRequest(OPENED);
    github.addPullRequest({ ...API, number: 3, headSha: NEXT, baseSha: BASE });
    github.uninstall(77); // revoked: acme/web is no longer reachable
    const handler = reconciler({
      config: () => config({ allowedRepositories: ["acme/web", "acme/api"] }),
    });

    const response = await handler(scheduledRun());

    expect(response.status).toBe(200);
    const report = (await response.json()) as RunReport;
    expect(report.repositories).toContainEqual({
      repository: "acme/web",
      outcome: "rejected",
      reason:
        "the App installation cannot reach the repository (not installed, uninstalled or not selected)",
    });
    expect((await reviewTasks()).map((task) => task.labels?.repository)).toEqual(["acme/api"]);
  });

  it("scopes each installation token to one repository with read access to pull requests", async () => {
    github.install(77, [WEB.repositoryId, API.repositoryId]);
    github.addPullRequest(OPENED);

    await reconciler()(scheduledRun());

    const tokenRequests = github.calls.filter((call) => call.path.endsWith("/access_tokens"));
    expect(tokenRequests.length).toBeGreaterThan(0);
    for (const call of tokenRequests) {
      expect(call.body).toMatchObject({ permissions: { pull_requests: "read" } });
      const scope = call.body as { repositories?: string[]; repository_ids?: number[] };
      expect([...(scope.repositories ?? []), ...(scope.repository_ids ?? [])]).toHaveLength(1);
    }
  });
});

describe("enabling every repository of an account (owner/*)", () => {
  const LEGACY = { owner: "acme", repo: "legacy", repositoryId: 1003 };
  const OTHER = { owner: "other", repo: "app", repositoryId: 3001 };

  it("reconciles every unarchived repository the account's installation reaches, and nothing else", async () => {
    github.install(77, [WEB.repositoryId, API.repositoryId, LEGACY.repositoryId, 1004]);
    github.install(78, [OTHER.repositoryId]);
    github.addRepository("acme/docs", 1004);
    github.addRepository("acme/legacy", LEGACY.repositoryId, { archived: true });
    github.addPullRequest(OPENED);
    github.addPullRequest({ ...API, number: 3, headSha: NEXT, baseSha: BASE });
    github.addPullRequest({ ...LEGACY, number: 4, headSha: NEXT, baseSha: BASE });
    github.addPullRequest({ ...OTHER, number: 5, headSha: NEXT, baseSha: BASE });
    const handler = reconciler({ config: () => config({ allowedRepositories: ["acme/*"] }) });

    const response = await handler(scheduledRun());

    expect(response.status).toBe(200);
    const report = (await response.json()) as RunReport;
    expect(report.repositories).toEqual([
      { repository: "acme/*", outcome: "listed", repositories: 3 },
      { repository: "acme/api", outcome: "listed", openPullRequests: 1 },
      { repository: "acme/docs", outcome: "listed", openPullRequests: 0 },
      { repository: "acme/web", outcome: "listed", openPullRequests: 1 },
    ]);
    expect((await reviewTasks()).map((task) => task.labels?.repository).sort()).toEqual([
      "acme/api",
      "acme/web",
    ]);
    expect(github.calls.some((call) => call.path.startsWith("/repos/other/"))).toBe(false);
    expect(github.calls.some((call) => call.path === "/repos/acme/legacy/pulls")).toBe(false);
  });

  it("lists a repository enabled both by name and by its owner once", async () => {
    github.install(77, [WEB.repositoryId]);
    github.addPullRequest(OPENED);
    const handler = reconciler({
      config: () => config({ allowedRepositories: ["acme/web", "acme/*"] }),
    });

    const report = (await (await handler(scheduledRun())).json()) as RunReport;

    expect(report.repositories.map((entry) => entry.repository)).toEqual(["acme/*", "acme/web"]);
    expect(github.calls.filter((call) => call.path === "/repos/acme/web/pulls")).toHaveLength(1);
    expect(await reviewTasks()).toHaveLength(1);
  });

  it("finds a personal account's installation as well as an organization's", async () => {
    github.personalAccounts.add("solo");
    github.install(79, [4001]);
    github.addPullRequest({
      owner: "solo",
      repo: "app",
      repositoryId: 4001,
      number: 1,
      headSha: HEAD,
      baseSha: BASE,
    });
    const handler = reconciler({ config: () => config({ allowedRepositories: ["solo/*"] }) });

    const response = await handler(scheduledRun());

    expect(response.status).toBe(200);
    expect((await reviewTasks()).map((task) => task.labels?.repository)).toEqual(["solo/app"]);
  });

  it("rejects an account the App is not installed on and still reconciles the rest", async () => {
    github.addPullRequest(OPENED);
    const handler = reconciler({
      config: () => config({ allowedRepositories: ["nobody/*", "acme/web"] }),
    });

    const response = await handler(scheduledRun());

    expect(response.status).toBe(200);
    const report = (await response.json()) as RunReport;
    expect(report.repositories).toContainEqual({
      repository: "nobody/*",
      outcome: "rejected",
      reason: "the App is not installed on this account, or was uninstalled",
    });
    expect((await reviewTasks()).map((task) => task.labels?.repository)).toEqual(["acme/web"]);
  });

  it("lists an account's repositories with a read-only token", async () => {
    github.install(77, [WEB.repositoryId]);
    github.addPullRequest(OPENED);

    await reconciler({ config: () => config({ allowedRepositories: ["acme/*"] }) })(scheduledRun());

    const accountTokens = github.calls.filter(
      (call) =>
        call.path.endsWith("/access_tokens") &&
        !(call.body as { repository_ids?: unknown; repositories?: unknown }).repository_ids &&
        !(call.body as { repositories?: unknown }).repositories,
    );
    expect(accountTokens).toHaveLength(1);
    expect(accountTokens[0]?.body).toEqual({
      permissions: { metadata: "read", pull_requests: "read" },
    });
  });
});

describe("unauthenticated invocations do nothing", () => {
  it.each([
    ["no authorization", null],
    ["a wrong secret", "Bearer not-the-secret"],
    ["the secret without its scheme", SECRET],
  ])("refuses a run with %s before calling GitHub or Board", async (_label, authorization) => {
    github.addPullRequest(OPENED);

    const response = await reconciler()(scheduledRun({ authorization }));

    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ outcome: "rejected" });
    expect(github.calls).toEqual([]);
    expect(await reviewTasks()).toEqual([]);
  });

  it.each([
    ["unset", "", "CRON_SECRET is not set"],
    ["too short to resist guessing", "short", "CRON_SECRET must be at least 16 characters"],
  ])(
    "refuses every run while CRON_SECRET is %s, naming only the setting",
    async (_label, secret, reason) => {
      github.addPullRequest(OPENED);
      const handler = reconciler({ config: () => config({ scheduledRunSecret: secret }) });

      const response = await handler(scheduledRun({ authorization: `Bearer ${secret}` }));

      expect(response.status).toBe(500);
      expect(await response.json()).toMatchObject({ reason: `bridge misconfigured: ${reason}` });
      expect(github.calls).toEqual([]);
    },
  );

  it("answers only the methods schedulers and the operator use", async () => {
    const response = await reconciler()(scheduledRun({ method: "DELETE" }));

    expect(response.status).toBe(405);
    expect(github.calls).toEqual([]);
  });

  it("keeps the CRON_SECRET and App credentials out of reports and logs", async () => {
    github.addPullRequest(OPENED);

    const response = await reconciler()(scheduledRun());

    const text = `${await response.text()}${JSON.stringify(logs)}`;
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain(github.privateKey.split("\n")[1]);
    for (const token of github.mintedTokens) expect(text).not.toContain(token);
  });
});

describe("bounded runs over many PRs", () => {
  const MANY = 130;

  beforeEach(() => {
    for (let number = 1; number <= MANY; number++) {
      github.addPullRequest({ ...OPENED, number, headSha: number.toString(16).padStart(40, "0") });
    }
  });

  it("covers every open PR across pages in consecutive scheduled runs", async () => {
    let clock = Date.UTC(2026, 10, 23, 10, 0);
    const handler = reconciler({ pullRequestsPerRun: 50, now: () => clock });

    const seen = new Set<number>();
    for (let run = 0; run < 3; run++) {
      const response = await handler(scheduledRun());
      expect(response.status).toBe(200);
      for (const pr of ((await response.json()) as RunReport).pullRequests) seen.add(pr.pr);
      clock += 5 * 60_000;
    }

    expect(seen.size).toBe(MANY);
    expect(github.calls.filter((call) => call.path === "/repos/acme/web/pulls")).toHaveLength(6);
    expect(await reviewTasks()).toHaveLength(MANY);
  }, 30_000);

  it("lets the operator walk the whole set on demand, from where each run stopped", async () => {
    const handler = reconciler({ pullRequestsPerRun: 50 });

    const outcomes: string[] = [];
    let from = 0;
    do {
      const response = await handler(operatorRun(from));
      const report = (await response.json()) as RunReport & {
        scan: { next: number; total: number };
      };
      expect(report.scan.total).toBe(MANY);
      outcomes.push(...report.pullRequests.map((pr) => pr.outcome));
      from = report.scan.next;
    } while (from !== 0);

    expect(outcomes).toHaveLength(MANY);
    expect(new Set(outcomes)).toEqual(new Set(["admitted"]));
    expect(await reviewTasks()).toHaveLength(MANY);
  }, 30_000);

  it("stops within its budget, says what it did not reach and continues next run", async () => {
    const handler = reconciler({
      budgetMs: 1_000,
      admissionDeadlineMs: 900,
      pullRequestsPerRun: MANY,
    });

    const partial = await handler(operatorRun(0));

    expect(partial.status).toBe(503);
    const report = (await partial.json()) as RunReport & {
      scan: { visited: number; unreached: number; next: number };
    };
    expect(report.scan.unreached).toBeGreaterThan(0);
    expect(report.scan.visited + report.scan.unreached).toBe(MANY);
    const rest = await reconciler({ pullRequestsPerRun: MANY })(operatorRun(report.scan.next));
    expect(rest.status).toBe(200);
    expect(await reviewTasks()).toHaveLength(MANY);
  }, 30_000);
});
