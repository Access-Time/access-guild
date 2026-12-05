import { generateKeyPairSync } from "node:crypto";
import { parseReviewTaskText } from "@access-guild/contracts";
import { type Board, BoardError, board } from "@vercel/board";
import { local } from "@vercel/board/backend-local";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { delivery, pullRequestEvent, sign, WEBHOOK_SECRET } from "../testing/deliveries.ts";
import {
  APP_SLUG,
  type GitHubDouble,
  type PullRequestFixture,
  startGitHubDouble,
} from "../testing/github-double.ts";
import { seedEarlierReviews } from "../testing/review-tasks.ts";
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
      boardChannel: CHANNEL,
      githubApiUrl: github.url,
    }),
    board: team.as("bridge"),
    log: (entry) => logs.push(entry),
    ...overrides,
  });
}

async function tasksOfKind(kind: string) {
  return (await team.tasks.list({ channel: CHANNEL, state: "all", label: { kind } })).tasks;
}

const reviewTasks = () => tasksOfKind("review");
const explainTasks = () => tasksOfKind("explain");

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
      owner: "board:client:bridge",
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
      .tasks.claim({ channel: CHANNEL, from: ["board:client:bridge"], label: { kind: "review" } });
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

  it.each(["reopened", "ready_for_review", "synchronize"])(
    "admits the current head when a PR is %s",
    async (action) => {
      const response = await bridge()(delivery(pullRequestEvent(OPENED, { action })));

      expect(response.status).toBe(202);
      const [task] = await reviewTasks();
      expect(parseReviewTaskText(task?.message.text ?? "")).toMatchObject({
        requestId: `github:1001:pr:12:head:${HEAD}:automatic`,
        source: { action },
      });
    },
  );

  it.each(["reopened", "synchronize"])("defers a draft that is %s", async (action) => {
    github.addPullRequest({ ...OPENED, draft: true });

    const response = await bridge()(delivery(pullRequestEvent(OPENED, { action })));

    expect(await response.json()).toMatchObject({ reason: "draft deferred until ready" });
    expect(await reviewTasks()).toEqual([]);
  });

  it.each(["closed", "labeled", "edited", "converted_to_draft"])(
    "does not admit work for action %s",
    async (action) => {
      const response = await bridge()(delivery(pullRequestEvent(OPENED, { action })));

      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ outcome: "ignored" });
      expect(await reviewTasks()).toEqual([]);
      expect(github.calls).toEqual([]);
    },
  );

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

describe("following the latest PR snapshot", () => {
  const NEXT = "c".repeat(40);
  const LATEST = "d".repeat(40);

  function pushHead(headSha: string, pr: PullRequestFixture = OPENED) {
    github.addPullRequest({ ...pr, headSha });
  }

  async function taskFor(headSha: string) {
    const tasks = (await reviewTasks()).filter((task) => task.message.labels?.head === headSha);
    expect(tasks).toHaveLength(1);
    return tasks[0]?.message;
  }

  it("admits one automatic task for a head whatever events and deliveries describe it", async () => {
    const handler = bridge();

    const responses = await Promise.all(
      ["opened", "synchronize", "ready_for_review", "reopened", "synchronize"].map((action, n) =>
        handler(delivery(pullRequestEvent(OPENED, { action }), { deliveryId: `delivery-${n}` })),
      ),
    );

    expect(responses.map((response) => response.status)).toEqual([202, 202, 202, 202, 202]);
    const tasks = await reviewTasks();
    expect(tasks).toHaveLength(1);
    expect(tasks[0]?.message.task?.state).toBe("ready");
  });

  it("supersedes the unclaimed task of an older head when commits arrive", async () => {
    const handler = bridge();
    await handler(delivery(pullRequestEvent(OPENED)));
    pushHead(NEXT);

    const response = await handler(
      delivery(pullRequestEvent({ ...OPENED, headSha: NEXT }, { action: "synchronize" })),
    );

    expect(response.status).toBe(202);
    const current = await taskFor(NEXT);
    expect(await response.json()).toMatchObject({ outcome: "admitted", taskId: current?.id });
    expect(current?.task?.state).toBe("ready");
    const obsolete = await taskFor(HEAD);
    expect(obsolete?.task).toMatchObject({
      state: "canceled",
      reason: `superseded by head ${NEXT}`,
    });
    expect(obsolete?.labels).toMatchObject({ head: HEAD, "superseded-by": NEXT });
    const claim = await team
      .as("reviewer")
      .tasks.claim({ channel: CHANNEL, from: ["board:client:bridge"], label: { kind: "review" } });
    expect(claim?.task.id).toBe(current?.id);
  });

  it("ends a reviewer's claim on an obsolete head and tells it why, keeping its work log", async () => {
    const handler = bridge();
    await handler(delivery(pullRequestEvent(OPENED)));
    const reviewer = team.as("reviewer");
    const claim = await reviewer.tasks.claim({
      channel: CHANNEL,
      from: ["board:client:bridge"],
      label: { kind: "review" },
    });
    await reviewer.reply(claim?.task.id ?? "", "standards pass started");
    pushHead(NEXT);

    await handler(delivery(pullRequestEvent(OPENED, { action: "synchronize" })));

    await expect(claim?.renew()).rejects.toMatchObject({ code: "claim_lost" });
    await expect(claim?.complete("report for the old head")).rejects.toMatchObject({
      code: "claim_lost",
    });
    const thread = await team.thread(claim?.task.id ?? "");
    expect(thread.message.task).toMatchObject({
      state: "canceled",
      reason: `superseded by head ${NEXT}`,
    });
    expect(thread.message.labels?.["superseded-by"]).toBe(NEXT);
    expect(thread.replies.map((reply) => reply.text)).toContain("standards pass started");
    expect((await taskFor(NEXT))?.task?.state).toBe("ready");
  });

  it("marks a completed review of an obsolete head superseded without touching its report", async () => {
    const handler = bridge();
    await handler(delivery(pullRequestEvent(OPENED)));
    const claim = await team
      .as("reviewer")
      .tasks.claim({ channel: CHANNEL, from: ["board:client:bridge"], label: { kind: "review" } });
    await claim?.complete("verdict PASS for the old head");
    pushHead(NEXT);

    const response = await handler(delivery(pullRequestEvent(OPENED, { action: "synchronize" })));

    expect(response.status).toBe(202);
    const completed = await taskFor(HEAD);
    expect(completed?.task).toMatchObject({
      state: "completed",
      result: "verdict PASS for the old head",
    });
    expect(completed?.labels?.["superseded-by"]).toBe(NEXT);
  });

  describe("the App's approvals of older heads", () => {
    const approve = (login: string, commitId: string) =>
      github.addReview("acme/web", OPENED.number, {
        user: { login, type: login.endsWith("[bot]") ? "Bot" : "User" },
        body: "approved",
        event: "APPROVE",
        state: "APPROVED",
        commitId,
        comments: [],
      });
    const reviewStates = () =>
      github.reviews("acme/web", OPENED.number).map((review) => [review.commitId, review.state]);

    beforeEach(() => {
      github.install(77, [OPENED.repositoryId], { metadata: "read", pull_requests: "write" });
    });

    it("dismisses the App's approval of an older head once a push supersedes it", async () => {
      const handler = bridge();
      await handler(delivery(pullRequestEvent(OPENED)));
      approve(`${APP_SLUG}[bot]`, HEAD);
      approve("alice", HEAD);
      pushHead(NEXT);

      const response = await handler(
        delivery(pullRequestEvent({ ...OPENED, headSha: NEXT }, { action: "synchronize" })),
      );

      expect(response.status).toBe(202);
      const [app, person] = github.reviews("acme/web", OPENED.number);
      expect(await response.json()).toMatchObject({
        outcome: "admitted",
        approvalsDismissed: [app?.id],
      });
      expect(app?.state).toBe("DISMISSED");
      expect(app?.dismissal).toContain(`The PR moved to \`${NEXT.slice(0, 7)}\``);
      expect(person?.state).toBe("APPROVED");
    });

    it("keeps the App's approval of the current head, and asks for no write access to keep it", async () => {
      const handler = bridge();
      await handler(delivery(pullRequestEvent(OPENED)));
      approve(`${APP_SLUG}[bot]`, HEAD);
      await handler(delivery(pullRequestEvent(OPENED, { action: "synchronize" })));
      pushHead(NEXT);
      approve(`${APP_SLUG}[bot]`, NEXT);

      await handler(
        delivery(pullRequestEvent({ ...OPENED, headSha: NEXT }, { action: "synchronize" })),
      );

      expect(reviewStates()).toEqual([
        [HEAD, "DISMISSED"],
        [NEXT, "APPROVED"],
      ]);
      const writeTokens = github.calls.filter(
        (call) =>
          call.path.endsWith("/access_tokens") &&
          JSON.stringify(call.body).includes('"pull_requests":"write"'),
      );
      expect(writeTokens).toHaveLength(1);
    });

    it("still admits the new head when GitHub refuses the dismissal", async () => {
      const handler = bridge();
      await handler(delivery(pullRequestEvent(OPENED)));
      approve(`${APP_SLUG}[bot]`, HEAD);
      github.dismissalFault = 403;
      pushHead(NEXT);

      const response = await handler(
        delivery(pullRequestEvent({ ...OPENED, headSha: NEXT }, { action: "synchronize" })),
      );

      expect(response.status).toBe(202);
      expect(await response.json()).toMatchObject({
        outcome: "admitted",
        approvalDismissal: expect.stringContaining("failed"),
      });
      expect(reviewStates()).toEqual([[HEAD, "APPROVED"]]);
      expect((await taskFor(NEXT))?.task?.state).toBe("ready");
    });
  });

  it("does not let a late delivery for an older head revive or replace current work", async () => {
    const handler = bridge();
    await handler(delivery(pullRequestEvent(OPENED)));
    pushHead(NEXT);
    await handler(
      delivery(pullRequestEvent({ ...OPENED, headSha: NEXT }, { action: "synchronize" })),
    );

    const late = await Promise.all([
      handler(delivery(pullRequestEvent(OPENED, { action: "opened" }))),
      handler(delivery(pullRequestEvent(OPENED, { action: "ready_for_review" }))),
    ]);

    const current = await taskFor(NEXT);
    for (const response of late) {
      expect(await response.json()).toMatchObject({ outcome: "admitted", taskId: current?.id });
    }
    expect(current?.task?.state).toBe("ready");
    expect((await taskFor(HEAD))?.task?.state).toBe("canceled");
    expect(await reviewTasks()).toHaveLength(2);
  });

  it("supersedes the work a delivery admitted when the head moves while it runs", async () => {
    const handler = bridge();
    github.afterPullRequestRead = (reads) => {
      if (reads === 1) pushHead(NEXT);
    };

    const stale = await handler(delivery(pullRequestEvent(OPENED, { action: "opened" })));

    expect(stale.status).toBe(200);
    const obsolete = await taskFor(HEAD);
    expect(await stale.json()).toMatchObject({
      outcome: "superseded",
      taskId: obsolete?.id,
      supersededBy: NEXT,
    });
    expect(obsolete?.task?.state).toBe("canceled");

    const current = await handler(delivery(pullRequestEvent(OPENED, { action: "synchronize" })));
    expect(current.status).toBe(202);
    expect((await taskFor(NEXT))?.task?.state).toBe("ready");
  });

  it("never lets a delivery that read an older head supersede newer work", async () => {
    const handler = bridge();
    let newer: Response | undefined;
    github.afterPullRequestRead = async (reads) => {
      if (reads !== 1) return;
      pushHead(NEXT);
      newer = await handler(delivery(pullRequestEvent(OPENED, { action: "synchronize" })));
    };

    const older = await handler(delivery(pullRequestEvent(OPENED, { action: "opened" })));

    expect(newer?.status).toBe(202);
    const current = await taskFor(NEXT);
    expect(current?.task?.state).toBe("ready");
    expect(current?.labels?.["superseded-by"]).toBeUndefined();
    const obsolete = await taskFor(HEAD);
    expect(obsolete?.task?.state).toBe("canceled");
    expect(await older.json()).toMatchObject({ outcome: "superseded", taskId: obsolete?.id });
  });

  it("keeps exactly the latest head open when deliveries for several pushes race", async () => {
    const handler = bridge();
    await handler(delivery(pullRequestEvent(OPENED)));
    pushHead(NEXT);
    const forNext = handler(delivery(pullRequestEvent(OPENED, { action: "synchronize" })));
    pushHead(LATEST);
    const forLatest = handler(delivery(pullRequestEvent(OPENED, { action: "synchronize" })));
    await Promise.all([forNext, forLatest, forNext]);
    await handler(delivery(pullRequestEvent(OPENED, { action: "synchronize" })));

    const open = (await reviewTasks()).filter((task) =>
      ["ready", "claimed"].includes(task.message.task?.state ?? ""),
    );
    expect(open.map((task) => task.message.labels?.head)).toEqual([LATEST]);
    for (const task of await reviewTasks()) {
      if (task.message.labels?.head !== LATEST) {
        expect(task.message.labels?.["superseded-by"]).toBe(LATEST);
      }
    }
  });

  it("supersedes old work when commits land on a PR converted back to draft", async () => {
    const handler = bridge();
    await handler(delivery(pullRequestEvent(OPENED)));
    github.addPullRequest({ ...OPENED, headSha: NEXT, draft: true });

    const response = await handler(delivery(pullRequestEvent(OPENED, { action: "synchronize" })));

    expect(await response.json()).toMatchObject({
      outcome: "ignored",
      reason: "draft deferred until ready",
    });
    expect((await taskFor(HEAD))?.task?.state).toBe("canceled");
    expect(await reviewTasks()).toHaveLength(1);
  });

  it("follows a fork PR's new head through the base repository only", async () => {
    const fork = {
      ...OPENED,
      number: 31,
      headRef: "patch-1",
      fork: { fullName: "contributor/web", id: 5005 },
    };
    github.addPullRequest(fork);
    const handler = bridge();
    await handler(delivery(pullRequestEvent(fork)));
    pushHead(NEXT, fork);

    const response = await handler(delivery(pullRequestEvent(fork, { action: "synchronize" })));

    expect(response.status).toBe(202);
    expect(parseReviewTaskText((await taskFor(NEXT))?.text ?? "").pullRequest).toMatchObject({
      fromFork: true,
      head: { sha: NEXT, repositoryFullName: "contributor/web" },
    });
    expect((await taskFor(HEAD))?.task?.state).toBe("canceled");
    const tokenRequests = github.calls.filter((call) => call.path.endsWith("/access_tokens"));
    for (const call of tokenRequests) {
      expect(call.body).toEqual({ repository_ids: [1001], permissions: { pull_requests: "read" } });
    }
    expect(github.calls.some((call) => call.path.includes("contributor"))).toBe(false);
  });

  it("leaves other producers' tasks for the same PR alone", async () => {
    await team.as("impostor").tasks.create(CHANNEL, {
      text: "forged review task",
      labels: { kind: "review", repository: "acme/web", pr: "12", head: HEAD },
    });
    pushHead(NEXT);

    const response = await bridge()(delivery(pullRequestEvent(OPENED, { action: "synchronize" })));

    expect(response.status).toBe(202);
    const forged = (await reviewTasks()).find((task) => task.message.text === "forged review task");
    expect(forged?.message.task?.state).toBe("ready");
    expect(forged?.message.labels?.["superseded-by"]).toBeUndefined();
  });

  it("reports unrecorded supersession as a failed delivery and records it on retry", async () => {
    await bridge()(delivery(pullRequestEvent(OPENED)));
    pushHead(NEXT);
    const real = team.as("bridge");
    let failCancel = true;
    const handler = bridge({
      board: {
        me: () => real.me(),
        label: (id, change) => real.label(id, change),
        tasks: {
          create: (channel, input) => real.tasks.create(channel, input),
          list: (query) => real.tasks.list(query),
          async cancel(id, reason) {
            if (failCancel) {
              failCancel = false;
              throw new BoardError("unreachable", "Board didn't answer", 502);
            }
            return real.tasks.cancel(id, reason);
          },
        },
      },
    });

    const failed = await handler(delivery(pullRequestEvent(OPENED, { action: "synchronize" })));

    expect(failed.status).toBe(503);
    expect(await failed.json()).toMatchObject({
      reason: "Board did not record superseded work; retry the delivery",
      taskId: (await taskFor(NEXT))?.id,
    });
    expect((await taskFor(HEAD))?.task?.state).toBe("ready");

    const retried = await handler(delivery(pullRequestEvent(OPENED, { action: "synchronize" })));
    expect(retried.status).toBe(202);
    expect((await taskFor(HEAD))?.task?.state).toBe("canceled");
    expect(await reviewTasks()).toHaveLength(2);
  });

  it("fails the delivery visibly when the PR has more review and explain tasks than supersession reads", async () => {
    const handler = bridge();
    await seedEarlierReviews(team.as("bridge"), OPENED, 498);

    const atLimit = await handler(delivery(pullRequestEvent(OPENED)));

    expect(atLimit.status).toBe(202);

    await seedEarlierReviews(team.as("bridge"), OPENED, 1);
    const overLimit = await handler(delivery(pullRequestEvent(OPENED)));

    expect(overLimit.status).toBe(503);
    expect(await overLimit.json()).toMatchObject({
      outcome: "failed",
      reason:
        "more than 500 review and explain tasks on Board for the PR; only the oldest 500 are read, so newer work cannot be superseded",
    });
  }, 30_000);

  it("does not silently reopen a head that returns after it was superseded", async () => {
    const handler = bridge();
    await handler(delivery(pullRequestEvent(OPENED)));
    pushHead(NEXT);
    await handler(delivery(pullRequestEvent(OPENED, { action: "synchronize" })));
    pushHead(HEAD);

    const response = await handler(delivery(pullRequestEvent(OPENED, { action: "synchronize" })));

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      outcome: "ignored",
      reason: "automatic review of this head was canceled earlier; a new push requests another",
    });
    expect((await taskFor(NEXT))?.labels?.["superseded-by"]).toBe(HEAD);
    expect((await taskFor(HEAD))?.task?.state).toBe("canceled");
  });
});

describe("retrying a failed review", () => {
  const FIRST = `github:${OPENED.repositoryId}:pr:${OPENED.number}:head:${HEAD}:automatic`;

  async function failReview() {
    const reviewer = team.as("reviewer");
    const claim = await reviewer.tasks.claim({
      channel: CHANNEL,
      from: ["board:client:bridge"],
      label: { kind: "review" },
    });
    await claim?.fail("review attempts exhausted");
  }

  async function taskOf(requestId: string) {
    const tasks = (await reviewTasks()).filter(
      (task) => parseReviewTaskText(task.message.text).requestId === requestId,
    );
    expect(tasks).toHaveLength(1);
    return tasks[0]?.message;
  }

  const reopen = () => delivery(pullRequestEvent(OPENED, { action: "reopened" }));

  it("never retries a failed review on its own, and says how to retry", async () => {
    const handler = bridge();
    await handler(delivery(pullRequestEvent(OPENED)));
    await failReview();

    for (const action of ["opened", "synchronize", "ready_for_review"]) {
      const response = await handler(delivery(pullRequestEvent(OPENED, { action })));
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        outcome: "ignored",
        reason: "automatic review of this head failed; close and reopen the pull request to retry",
        requestId: FIRST,
      });
    }
    expect(await reviewTasks()).toHaveLength(1);
  });

  it("admits a review retry of the same head when the PR is reopened after a failed review", async () => {
    const handler = bridge();
    await handler(delivery(pullRequestEvent(OPENED)));
    await failReview();

    const response = await handler(reopen());

    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({
      outcome: "admitted",
      requestId: `${FIRST}:retry-1`,
    });
    const retry = await taskOf(`${FIRST}:retry-1`);
    expect(retry?.task?.state).toBe("ready");
    expect(retry?.labels).toMatchObject({ head: HEAD, trigger: "automatic", retry: "1" });
    expect((await taskOf(FIRST))?.task?.state).toBe("failed");
  });

  it("answers every later delivery for the head with its latest review", async () => {
    const handler = bridge();
    await handler(delivery(pullRequestEvent(OPENED)));
    await failReview();
    await handler(reopen());

    for (const event of [reopen(), delivery(pullRequestEvent(OPENED))]) {
      const response = await handler(event);
      expect(response.status).toBe(202);
      expect(await response.json()).toMatchObject({
        outcome: "admitted",
        requestId: `${FIRST}:retry-1`,
      });
    }
    expect(await reviewTasks()).toHaveLength(2);
  });

  it("numbers each further retry after another failure", async () => {
    const handler = bridge();
    await handler(delivery(pullRequestEvent(OPENED)));
    await failReview();
    await handler(reopen());
    await failReview();

    const response = await handler(reopen());

    expect(await response.json()).toMatchObject({
      outcome: "admitted",
      requestId: `${FIRST}:retry-2`,
    });
  });

  it("does not retry a review that did not fail when the PR is reopened", async () => {
    const handler = bridge();
    await handler(delivery(pullRequestEvent(OPENED)));

    const response = await handler(reopen());

    expect(await response.json()).toMatchObject({ outcome: "admitted", requestId: FIRST });
    expect(await reviewTasks()).toHaveLength(1);
  });

  it("supersedes a failed review's retry when commits arrive, like any review of an older head", async () => {
    const handler = bridge();
    await handler(delivery(pullRequestEvent(OPENED)));
    await failReview();
    await handler(reopen());
    github.addPullRequest({ ...OPENED, headSha: "c".repeat(40) });

    await handler(delivery(pullRequestEvent(OPENED, { action: "synchronize" })));

    const retry = await taskOf(`${FIRST}:retry-1`);
    expect(retry?.task?.state).toBe("canceled");
    expect(retry?.labels?.["superseded-by"]).toBe("c".repeat(40));
  });
});

describe("the explain task beside each review task", () => {
  const REVIEW_ID = `github:${OPENED.repositoryId}:pr:${OPENED.number}:head:${HEAD}:automatic`;
  const EXPLAIN_ID = `${REVIEW_ID}:explain`;
  const NEXT = "c".repeat(40);

  async function fail(kind: string) {
    const claim = await team.as(kind === "review" ? "reviewer" : "explainer").tasks.claim({
      channel: CHANNEL,
      from: ["board:client:bridge"],
      label: { kind },
    });
    await claim?.fail("attempts exhausted");
  }

  const requestIds = async (tasks: Awaited<ReturnType<typeof explainTasks>>) =>
    tasks.map((task) => parseReviewTaskText(task.message.text).requestId);
  const reopen = () => delivery(pullRequestEvent(OPENED, { action: "reopened" }));

  it("admits an explain task with the same review request under its own request id", async () => {
    const response = await bridge()(delivery(pullRequestEvent(OPENED)));

    expect(response.status).toBe(202);
    const [review] = await reviewTasks();
    const explains = await explainTasks();
    expect(explains).toHaveLength(1);
    const [explain] = explains;
    expect(await response.json()).toMatchObject({
      outcome: "admitted",
      taskId: review?.message.id,
      requestId: REVIEW_ID,
      explainTaskId: explain?.message.id,
      explainRequestId: EXPLAIN_ID,
    });
    expect(explain?.message.task).toMatchObject({ state: "ready", by: "board:client:bridge" });
    expect(explain?.message.labels).toMatchObject({
      kind: "explain",
      repository: "acme/web",
      pr: "12",
      head: HEAD,
      trigger: "automatic",
    });
    const reviewRequest = parseReviewTaskText(review?.message.text ?? "");
    expect(parseReviewTaskText(explain?.message.text ?? "")).toEqual({
      ...reviewRequest,
      requestId: EXPLAIN_ID,
    });
  });

  it("admits neither task for a draft", async () => {
    github.addPullRequest({ ...OPENED, draft: true });

    await bridge()(delivery(pullRequestEvent(OPENED)));

    expect(await reviewTasks()).toEqual([]);
    expect(await explainTasks()).toEqual([]);
  });

  it("supersedes the explain task of an older head with its review task", async () => {
    const handler = bridge();
    await handler(delivery(pullRequestEvent(OPENED)));
    github.addPullRequest({ ...OPENED, headSha: NEXT });

    const response = await handler(delivery(pullRequestEvent(OPENED, { action: "synchronize" })));

    const [review] = (await reviewTasks()).filter((task) => task.message.labels?.head === HEAD);
    const explains = await explainTasks();
    const obsolete = explains.find((task) => task.message.labels?.head === HEAD)?.message;
    expect((await response.json()) as { superseded: string[] }).toMatchObject({
      outcome: "admitted",
      superseded: expect.arrayContaining([review?.message.id, obsolete?.id]),
    });
    expect(obsolete?.task).toMatchObject({
      state: "canceled",
      reason: `superseded by head ${NEXT}`,
    });
    expect(obsolete?.labels?.["superseded-by"]).toBe(NEXT);
    const current = explains.find((task) => task.message.labels?.head === NEXT)?.message;
    expect(current?.task?.state).toBe("ready");
  });

  it("retries only the failed explain task when the PR is reopened", async () => {
    const handler = bridge();
    await handler(delivery(pullRequestEvent(OPENED)));
    await fail("explain");

    const response = await handler(reopen());

    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({
      outcome: "admitted",
      requestId: REVIEW_ID,
      explainRequestId: `${EXPLAIN_ID}:retry-1`,
    });
    expect(await requestIds(await reviewTasks())).toEqual([REVIEW_ID]);
    expect(await requestIds(await explainTasks())).toEqual([EXPLAIN_ID, `${EXPLAIN_ID}:retry-1`]);
    const retry = (await explainTasks()).at(-1)?.message;
    expect(retry?.labels).toMatchObject({ kind: "explain", head: HEAD, retry: "1" });
  });

  it("retries only the failed review task when the PR is reopened", async () => {
    const handler = bridge();
    await handler(delivery(pullRequestEvent(OPENED)));
    await fail("review");

    const response = await handler(reopen());

    expect(await response.json()).toMatchObject({
      outcome: "admitted",
      requestId: `${REVIEW_ID}:retry-1`,
      explainRequestId: EXPLAIN_ID,
    });
    expect(await requestIds(await reviewTasks())).toEqual([REVIEW_ID, `${REVIEW_ID}:retry-1`]);
    expect(await requestIds(await explainTasks())).toEqual([EXPLAIN_ID]);
  });

  it("reports an explain task Board did not confirm as a failed delivery, still superseding older work, and admits it on retry", async () => {
    const handler = bridge();
    await handler(delivery(pullRequestEvent(OPENED)));
    github.addPullRequest({ ...OPENED, headSha: NEXT });
    const real = team.as("bridge");
    let failExplain = true;
    const flaky = bridge({
      board: {
        me: () => real.me(),
        label: (id, change) => real.label(id, change),
        tasks: {
          async create(channel, input) {
            if (failExplain && input.labels?.kind === "explain") {
              failExplain = false;
              throw new BoardError("unreachable", "Board didn't answer", 502);
            }
            return real.tasks.create(channel, input);
          },
          list: (query) => real.tasks.list(query),
          cancel: (id, reason) => real.tasks.cancel(id, reason),
        },
      },
    });

    const failed = await flaky(delivery(pullRequestEvent(OPENED, { action: "synchronize" })));

    expect(failed.status).toBe(503);
    const review = (await reviewTasks()).find((task) => task.message.labels?.head === NEXT);
    expect(await failed.json()).toMatchObject({
      outcome: "failed",
      reason: "Board did not confirm the explain task; retry the delivery",
      taskId: review?.message.id,
      explainRequestId: `github:1001:pr:12:head:${NEXT}:automatic:explain`,
    });
    const older = (await explainTasks()).find((task) => task.message.labels?.head === HEAD);
    expect(older?.message.task?.state).toBe("canceled");

    const retried = await flaky(delivery(pullRequestEvent(OPENED, { action: "synchronize" })));
    expect(retried.status).toBe(202);
    expect((await reviewTasks()).filter((task) => task.message.labels?.head === NEXT)).toHaveLength(
      1,
    );
    expect(
      (await explainTasks()).filter((task) => task.message.labels?.head === NEXT),
    ).toHaveLength(1);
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
        boardChannel: CHANNEL,
        githubApiUrl: github.url,
      }),
      board: team.as("bridge"),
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

function faultyBoard(fault: "outage" | "lost-acknowledgement" | "no-answer"): ReviewTaskBoard {
  const real = team.as("bridge");
  let faults = 1;
  return {
    me: () => real.me(),
    label: (id, change) => real.label(id, change),
    tasks: {
      list: (query) => real.tasks.list(query),
      cancel: (id, reason) => real.tasks.cancel(id, reason),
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

  it("admits any repository of an account enabled with owner/*, and no other account's", async () => {
    const other = { ...OPENED, repo: "new-service", repositoryId: 2003 };
    const elsewhere = { ...OPENED, owner: "acme-evil", repositoryId: 2004 };
    github.install(77, [OPENED.repositoryId, other.repositoryId]);
    github.install(78, [elsewhere.repositoryId]);
    github.addPullRequest(other);
    github.addPullRequest(elsewhere);
    const handler = createWebhookHandler({
      config: () => ({
        webhookSecret: WEBHOOK_SECRET,
        appId: github.appId,
        privateKey: github.privateKey,
        allowedRepositories: ["acme/*"],
        boardChannel: CHANNEL,
        githubApiUrl: github.url,
      }),
      board: team.as("bridge"),
      log: () => {},
    });

    const admitted = await handler(delivery(pullRequestEvent(other)));
    const refused = await handler(delivery(pullRequestEvent(elsewhere)));

    expect(admitted.status).toBe(202);
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ reason: "repository not enabled" });
    expect((await reviewTasks()).map((task) => task.message.labels?.repository)).toEqual([
      "acme/new-service",
    ]);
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
      query: "",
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
