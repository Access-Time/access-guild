import { generateKeyPairSync } from "node:crypto";
import { parseReviewTaskText } from "@access-guild/contracts";
import { type Board, BoardError, board } from "@vercel/board";
import { local } from "@vercel/board/backend-local";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { delivery, pullRequestEvent, sign, WEBHOOK_SECRET } from "./test-support/deliveries.ts";
import {
  type GitHubDouble,
  type PullRequestFixture,
  startGitHubDouble,
} from "./test-support/github-double.ts";
import {
  BridgeConfigError,
  type BridgeOptions,
  createWebhookHandler,
  type ReviewTaskBoard,
} from "./webhook.ts";

const CHANNEL = "review";
const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);
const OPENED: PullRequestFixture = {
  owner: "acme",
  repo: "web",
  repositoryId: 1001,
  number: 12,
  headSha: HEAD,
  baseSha: BASE,
};

let github: GitHubDouble;
let team: Board;
let logs: Record<string, unknown>[];

beforeEach(async () => {
  logs = [];
  github = await startGitHubDouble();
  github.install(77, [OPENED.repositoryId]);
  github.addPullRequest(OPENED);
  team = board({ backend: local({ memory: true }) });
});

afterEach(async () => {
  await github.close();
});

function bridge(overrides: Partial<BridgeOptions> = {}) {
  return createWebhookHandler({
    config: () => ({
      webhookSecret: WEBHOOK_SECRET,
      appId: github.appId,
      privateKey: github.privateKey,
      allowedRepositories: ["acme/web"],
      reviewChannel: CHANNEL,
      githubApiUrl: github.url,
    }),
    board: team.as("github-bridge"),
    log: (entry) => logs.push(entry),
    ...overrides,
  });
}

async function reviewTasks() {
  return (await team.tasks.list({ channel: CHANNEL, state: "all" })).tasks;
}

describe("signed pull request deliveries", () => {
  it("admit a newly opened PR as a claimable review task from the bridge producer", async () => {
    await team.post(CHANNEL, "mirrored conversation for acme/web#12");

    const response = await bridge()(
      delivery(pullRequestEvent(OPENED), { deliveryId: "delivery-1" }),
    );

    expect(response.status).toBe(202);
    const tasks = await reviewTasks();
    expect(tasks).toHaveLength(1);
    const [task] = tasks;
    expect(await response.json()).toMatchObject({ outcome: "admitted", taskId: task?.message.id });
    expect(task?.message.task).toMatchObject({
      state: "ready",
      owner: "board:client:github-bridge",
    });
    expect(task?.message.labels).toMatchObject({
      kind: "review",
      repository: "acme/web",
      pr: "12",
      head: HEAD,
      trigger: "automatic",
    });
    expect(parseReviewTaskText(task?.message.text ?? "")).toEqual({
      schema: "access-guild.review-request/v1",
      requestId: `github:1001:pr:12:head:${HEAD}:automatic`,
      trigger: { kind: "automatic" },
      source: {
        kind: "github-webhook",
        event: "pull_request",
        action: "opened",
        deliveryId: "delivery-1",
        installationId: 77,
        receivedAt: expect.any(String),
      },
      repository: { id: 1001, fullName: "acme/web", url: "https://github.com/acme/web" },
      pullRequest: {
        number: 12,
        url: "https://github.com/acme/web/pull/12",
        head: { sha: HEAD, ref: "feature", repositoryFullName: "acme/web" },
        base: { sha: BASE, ref: "main" },
        fromFork: false,
        checkoutRef: "refs/pull/12/head",
      },
      requirements: [],
    });

    const claim = await team
      .as("reviewer")
      .tasks.claim({ channel: CHANNEL, from: ["board:client:github-bridge"] });
    expect(claim?.task.id).toBe(task?.message.id);
  });
});

describe("eligibility", () => {
  it("defers a PR opened as a draft", async () => {
    const draft = { ...OPENED, draft: true };
    github.addPullRequest(draft);

    const response = await bridge()(delivery(pullRequestEvent(draft)));

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      outcome: "ignored",
      reason: "draft deferred until ready",
    });
    expect(await reviewTasks()).toEqual([]);
  });

  it("decides on current GitHub state, not the delivery's copy of it", async () => {
    github.addPullRequest({ ...OPENED, draft: true });

    const response = await bridge()(delivery(pullRequestEvent({ ...OPENED, draft: false })));

    expect(await response.json()).toMatchObject({ reason: "draft deferred until ready" });
    expect(await reviewTasks()).toEqual([]);
  });

  it("pins the head GitHub reports now when it moved since the delivery", async () => {
    const moved = "c".repeat(40);
    github.addPullRequest({ ...OPENED, headSha: moved });

    await bridge()(delivery(pullRequestEvent(OPENED)));

    const [task] = await reviewTasks();
    expect(parseReviewTaskText(task?.message.text ?? "").pullRequest.head.sha).toBe(moved);
  });

  it("ignores a PR that is closed by the time the delivery arrives", async () => {
    github.addPullRequest({ ...OPENED, state: "closed" });

    const response = await bridge()(delivery(pullRequestEvent(OPENED)));

    expect(response.status).toBe(200);
    expect(await reviewTasks()).toEqual([]);
  });

  it.each(["closed", "labeled", "edited"])("does not admit work for action %s", async (action) => {
    const response = await bridge()(delivery(pullRequestEvent(OPENED, { action })));

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ outcome: "ignored" });
    expect(await reviewTasks()).toEqual([]);
    expect(github.calls).toEqual([]);
  });

  it("answers GitHub's signed ping and ignores other signed events", async () => {
    const ping = await bridge()(delivery({ zen: "Keep it logically awesome." }, { event: "ping" }));
    const push = await bridge()(delivery({ ref: "refs/heads/main" }, { event: "push" }));

    expect([ping.status, push.status]).toEqual([200, 200]);
    expect(await reviewTasks()).toEqual([]);
  });

  it("admits a fork PR through the base repository without fork access", async () => {
    const fork = {
      ...OPENED,
      number: 31,
      headRef: "patch-1",
      fork: { fullName: "contributor/web", id: 5005 },
    };
    github.addPullRequest(fork);

    const response = await bridge()(delivery(pullRequestEvent(fork)));

    expect(response.status).toBe(202);
    const [task] = await reviewTasks();
    const request = parseReviewTaskText(task?.message.text ?? "");
    expect(request.repository).toMatchObject({ id: 1001, fullName: "acme/web" });
    expect(request.pullRequest).toMatchObject({
      number: 31,
      head: { sha: HEAD, ref: "patch-1", repositoryFullName: "contributor/web" },
      fromFork: true,
      checkoutRef: "refs/pull/31/head",
    });
    const tokenRequests = github.calls.filter((call) => call.path.endsWith("/access_tokens"));
    expect(tokenRequests.map((call) => call.body)).toEqual([
      { repository_ids: [1001], permissions: { pull_requests: "read" } },
    ]);
  });
});

describe("credentials stay in the bridge", () => {
  it("keeps App, webhook and installation credentials out of the task and logs", async () => {
    await bridge()(delivery(pullRequestEvent(OPENED)));

    const [task] = await reviewTasks();
    const published = JSON.stringify({ task: task?.message, logs });
    const keyBody = github.privateKey.split("\n")[1] ?? "unreachable";
    for (const secret of [WEBHOOK_SECRET, keyBody, ...github.mintedTokens]) {
      expect(published).not.toContain(secret);
    }
    expect(github.mintedTokens).toHaveLength(1);
  });

  it("fails visibly, naming only the setting, when a credential is missing", async () => {
    const handler = bridge({
      config: () => {
        throw new BridgeConfigError("GITHUB_APP_PRIVATE_KEY is not set");
      },
    });

    const response = await handler(delivery(pullRequestEvent(OPENED)));

    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({
      reason: "bridge misconfigured: GITHUB_APP_PRIVATE_KEY is not set",
    });
    expect(await reviewTasks()).toEqual([]);
  });

  it("treats GitHub refusing the App's key as misconfiguration, not a rejected delivery", async () => {
    const otherKey = generateKeyPairSync("rsa", { modulusLength: 2048 })
      .privateKey.export({ type: "pkcs1", format: "pem" })
      .toString();
    const handler = createWebhookHandler({
      config: () => ({
        webhookSecret: WEBHOOK_SECRET,
        appId: github.appId,
        privateKey: otherKey,
        allowedRepositories: ["acme/web"],
        reviewChannel: CHANNEL,
        githubApiUrl: github.url,
      }),
      board: team.as("github-bridge"),
      log: (entry) => logs.push(entry),
    });

    const response = await handler(delivery(pullRequestEvent(OPENED)));

    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({
      reason: "bridge misconfigured: GitHub rejected the App credentials.",
    });
    expect(JSON.stringify(logs)).not.toContain(otherKey.split("\n")[1]);
  });
});

describe("requirement references", () => {
  async function admittedRequirements(body: string | null) {
    github.addPullRequest({ ...OPENED, body });
    const response = await bridge()(delivery(pullRequestEvent(OPENED)));
    expect(response.status).toBe(202);
    const [task] = await reviewTasks();
    return parseReviewTaskText(task?.message.text ?? "").requirements;
  }

  it("preserves issues the PR closes and links it labels as specifications", async () => {
    const body = [
      "Adds retry to payments.",
      "",
      "Closes #5, fixes acme/api#7 and resolves https://github.com/acme/docs/issues/9",
      "Spec: https://notion.so/acme/Payments-retry-123",
      "See the [requirements](https://docs.acme.dev/payments/retry.md) for details.",
      "Unrelated: https://example.com/cat.gif",
    ].join("\n");

    expect(await admittedRequirements(body)).toEqual([
      {
        kind: "issue",
        repository: "acme/web",
        number: 5,
        url: "https://github.com/acme/web/issues/5",
      },
      {
        kind: "issue",
        repository: "acme/api",
        number: 7,
        url: "https://github.com/acme/api/issues/7",
      },
      {
        kind: "issue",
        repository: "acme/docs",
        number: 9,
        url: "https://github.com/acme/docs/issues/9",
      },
      { kind: "link", url: "https://notion.so/acme/Payments-retry-123" },
      { kind: "link", url: "https://docs.acme.dev/payments/retry.md" },
    ]);
  });

  it("admits PRs without a description or any identified specification", async () => {
    expect(await admittedRequirements(null)).toEqual([]);
  });

  it("keeps a bounded number of references from an oversized description", async () => {
    const body = Array.from({ length: 40 }, (_, n) => `Closes #${n + 1}`).join("\n");

    expect(await admittedRequirements(body)).toHaveLength(10);
  });
});

/**
 * The bridge's Board handle with the first task creation failing at the transport: before
 * reaching Board (outage), after Board stored it (lost acknowledgement), or never answering.
 */
function faultyBoard(fault: "outage" | "lost-acknowledgement" | "no-answer"): ReviewTaskBoard {
  const real = team.as("github-bridge");
  let faults = 1;
  return {
    tasks: {
      async create(channel, input) {
        if (faults-- <= 0) return real.tasks.create(channel, input);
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

describe("durable admission", () => {
  it("admits one automatic task however often the opening is delivered", async () => {
    const event = pullRequestEvent(OPENED);
    const handler = bridge();

    const responses = await Promise.all([
      handler(delivery(event, { deliveryId: "first" })),
      handler(delivery(event, { deliveryId: "first" })),
    ]);
    responses.push(await handler(delivery(event, { deliveryId: "redelivered-by-operator" })));

    expect(responses.map((response) => response.status)).toEqual([202, 202, 202]);
    const tasks = await reviewTasks();
    expect(tasks).toHaveLength(1);
    const ids = await Promise.all(
      responses.map(async (response) => ((await response.json()) as { taskId: string }).taskId),
    );
    expect(new Set(ids)).toEqual(new Set([tasks[0]?.message.id]));
  });

  it("reports a Board outage as a failed delivery and admits on retry", async () => {
    const handler = bridge({ board: faultyBoard("outage") });

    const failed = await handler(delivery(pullRequestEvent(OPENED)));

    expect(failed.status).toBe(503);
    expect(await failed.json()).toMatchObject({
      outcome: "failed",
      reason: "Board did not confirm the task; retry the delivery",
    });
    expect(await reviewTasks()).toEqual([]);

    const retried = await handler(delivery(pullRequestEvent(OPENED)));
    expect(retried.status).toBe(202);
    expect(await reviewTasks()).toHaveLength(1);
  });

  it("reconciles an unacknowledged creation to the same task on retry", async () => {
    const handler = bridge({ board: faultyBoard("lost-acknowledgement") });

    const failed = await handler(delivery(pullRequestEvent(OPENED)));
    expect(failed.status).toBe(503);
    const [stored] = await reviewTasks();

    const retried = await handler(delivery(pullRequestEvent(OPENED)));
    expect(retried.status).toBe(202);
    expect(await retried.json()).toMatchObject({ taskId: stored?.message.id });
    expect(await reviewTasks()).toHaveLength(1);
  });

  it("fails the delivery within its deadline when Board never answers", async () => {
    const handler = bridge({ board: faultyBoard("no-answer"), deadlineMs: 300 });

    const started = performance.now();
    const failed = await handler(delivery(pullRequestEvent(OPENED)));

    expect(performance.now() - started).toBeLessThan(2_000);
    expect(failed.status).toBe(503);
    expect(await failed.json()).toMatchObject({
      reason: "Board did not confirm the task in time; retry the delivery",
    });
    const retried = await handler(delivery(pullRequestEvent(OPENED)));
    expect(retried.status).toBe(202);
    expect(await reviewTasks()).toHaveLength(1);
  });

  it("treats GitHub rate limiting as retryable, not as missing access", async () => {
    github.rateLimited = true;

    const response = await bridge()(delivery(pullRequestEvent(OPENED)));

    expect(response.status).toBe(503);
    expect(await reviewTasks()).toEqual([]);
  });

  it("reports a GitHub outage as a failed delivery without creating work", async () => {
    github.outage = 503;

    const response = await bridge()(delivery(pullRequestEvent(OPENED)));

    expect(response.status).toBe(503);
    expect(await reviewTasks()).toEqual([]);
  });
});

describe("repository policy and installation access", () => {
  it("rejects a repository the factory does not enable, before calling GitHub", async () => {
    const other = { ...OPENED, repo: "secret-project", repositoryId: 2002 };
    github.install(77, [OPENED.repositoryId, other.repositoryId]);
    github.addPullRequest(other);

    const response = await bridge()(delivery(pullRequestEvent(other)));

    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ reason: "repository not enabled" });
    expect(await reviewTasks()).toEqual([]);
    expect(github.calls).toEqual([]);
  });

  it("rejects an enabled repository the App installation was not granted", async () => {
    github.install(77, [9999]);

    const response = await bridge()(delivery(pullRequestEvent(OPENED)));

    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({
      reason: "installation lacks access to the pull request",
    });
    expect(await reviewTasks()).toEqual([]);
  });

  it("rejects a delivery naming an installation that does not exist", async () => {
    const response = await bridge()(delivery(pullRequestEvent(OPENED, { installationId: 5150 })));

    expect(response.status).toBe(403);
    expect(await reviewTasks()).toEqual([]);
  });

  it("asks GitHub only for read access to pull requests of the one repository", async () => {
    await bridge()(delivery(pullRequestEvent(OPENED)));

    expect(github.calls[0]).toEqual({
      method: "POST",
      path: "/app/installations/77/access_tokens",
      body: { repository_ids: [1001], permissions: { pull_requests: "read" } },
    });
  });
});

describe("unauthenticated deliveries create no work", () => {
  const body = JSON.stringify(pullRequestEvent(OPENED));
  const changed = body.replace('"number":12', '"number":13');

  it.each([
    ["changed body bytes", { body: changed, signature: sign(body) }],
    ["a missing signature", { body, signature: null }],
    ["a malformed signature", { body, signature: `sha256=${"z".repeat(64)}` }],
    ["a SHA-1 signature", { body, signature: `sha1=${"0".repeat(40)}` }],
    ["another secret's signature", { body, signature: sign(body, "not-the-secret") }],
  ])("rejects %s", async (_label, { body: sent, signature }) => {
    const headers = new Headers({ "x-github-event": "pull_request", "x-github-delivery": "d-1" });
    if (signature !== null) headers.set("x-hub-signature-256", signature);

    const response = await bridge()(
      new Request("https://bridge.test/api/github/webhook", {
        method: "POST",
        headers,
        body: sent,
      }),
    );

    expect(response.status).toBe(401);
    expect(await reviewTasks()).toEqual([]);
    expect(github.calls).toEqual([]);
  });

  it("verifies the original bytes, not a re-serialization of them", async () => {
    const spaced = JSON.stringify(pullRequestEvent(OPENED), null, 4);
    const response = await bridge()(
      new Request("https://bridge.test/api/github/webhook", {
        method: "POST",
        headers: {
          "x-github-event": "pull_request",
          "x-github-delivery": "d-2",
          "x-hub-signature-256": sign(spaced),
        },
        body: spaced,
      }),
    );

    expect(response.status).toBe(202);
  });
});
