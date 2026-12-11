import { generateKeyPairSync } from "node:crypto";
import type { TaskKind } from "@access-guild/contracts/agent-roles";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../../convex/_generated/api.js";
import type { Doc, Id } from "../../convex/_generated/dataModel.js";
import { claimAs, MINUTE } from "../../testing/board.ts";
import { deliver, deliveryInit, pullRequestEvent, sign } from "../../testing/deliveries.ts";
import {
  APP_SLUG,
  type GitHubDouble,
  gitHubDouble,
  type PullRequestFixture,
} from "../../testing/github-double.ts";
import {
  connectGitHubDouble,
  disconnectGitHubDouble,
  WEBHOOK_SECRET,
} from "../../testing/github-environment.ts";
import { type HubTest, hubTest, machineKeyFor, refusalOf } from "../../testing/hub.ts";
import { gitHubConfig } from "./github-config.ts";
import { createWebhookHandler } from "./webhook.ts";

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
const REVIEW_KEY = `github:1001:pr:12@${HEAD}:automatic`;
const EXPLAIN_KEY = `${REVIEW_KEY}:explain`;
const READ_ONLY = { pull_requests: "read", metadata: "read" };

let github: GitHubDouble;
let t: HubTest;

beforeEach(() => {
  github = gitHubDouble();
  github.install(77, [OPENED.repositoryId]);
  github.addPullRequest(OPENED);
  connectGitHubDouble(github);
  t = hubTest();
});

afterEach(() => {
  disconnectGitHubDouble();
});

function tasksOf(kind: TaskKind): Promise<Doc<"tasks">[]> {
  return t.run(async (ctx) =>
    (await ctx.db.query("tasks").collect()).filter((task) => task.kind === kind),
  );
}

async function taskFor(kind: TaskKind, head: string): Promise<Doc<"tasks"> | undefined> {
  const tasks = (await tasksOf(kind)).filter((task) => task.version === head);
  expect(tasks).toHaveLength(1);
  return tasks[0];
}

function eventsOf(task: Id<"tasks"> | undefined) {
  return t.run(async (ctx) =>
    (await ctx.db.query("taskEvents").collect())
      .filter((event) => event.task === task)
      .map(({ type, data, agent, epoch }) => ({ type, data, agent, epoch })),
  );
}

function pushHead(headSha: string, pr: PullRequestFixture = OPENED) {
  github.addPullRequest({ ...pr, headSha });
}

describe("signed pull request deliveries", () => {
  it("admit a newly opened PR as a ready review task and a ready explain task", async () => {
    const response = await deliver(t, pullRequestEvent(OPENED), { deliveryId: "delivery-1" });

    expect(response.status).toBe(202);
    const [review] = await tasksOf("review");
    const [explain] = await tasksOf("explain");
    expect(await response.json()).toMatchObject({
      outcome: "admitted",
      taskId: review?._id,
      requestId: REVIEW_KEY,
      explainTaskId: explain?._id,
      explainRequestId: EXPLAIN_KEY,
    });
    const request = {
      schema: "access-guild.task-request/v1",
      requestId: REVIEW_KEY,
      trigger: { kind: "automatic" },
      subject: {
        source: "github-pull-request",
        webhook: {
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
      },
    };
    expect(review).toMatchObject({
      kind: "review",
      key: REVIEW_KEY,
      request,
      subjectKey: "github:1001:pr:12",
      version: HEAD,
      state: "ready",
      epoch: 0,
      attempts: 0,
      budget: { counted: 0, maxAttempts: 3, releasedMs: 0 },
    });
    expect(review?.retry).toBeUndefined();
    expect(explain).toMatchObject({
      kind: "explain",
      key: EXPLAIN_KEY,
      request: { ...request, requestId: EXPLAIN_KEY },
      state: "ready",
    });
  });
});

describe("eligibility", () => {
  it("defers a PR opened as a draft", async () => {
    github.addPullRequest({ ...OPENED, draft: true });

    const response = await deliver(t, pullRequestEvent({ ...OPENED, draft: true }));

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      outcome: "ignored",
      reason: "draft deferred until ready",
    });
    expect(await tasksOf("review")).toEqual([]);
    expect(await tasksOf("explain")).toEqual([]);
  });

  it("decides on current GitHub state, not the delivery's copy of it", async () => {
    github.addPullRequest({ ...OPENED, draft: true });

    const response = await deliver(t, pullRequestEvent({ ...OPENED, draft: false }));

    expect(await response.json()).toMatchObject({ reason: "draft deferred until ready" });
    expect(await tasksOf("review")).toEqual([]);
  });

  it("pins the head GitHub reports now when it moved since the delivery", async () => {
    const moved = "c".repeat(40);
    github.addPullRequest({ ...OPENED, headSha: moved });

    await deliver(t, pullRequestEvent(OPENED));

    const [review] = await tasksOf("review");
    expect(review?.request.subject.pullRequest.head.sha).toBe(moved);
    expect(review?.version).toBe(moved);
  });

  it("ignores a PR that is closed by the time the delivery arrives", async () => {
    github.addPullRequest({ ...OPENED, state: "closed" });

    const response = await deliver(t, pullRequestEvent(OPENED));

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      outcome: "ignored",
      reason: "pull request not open",
    });
    expect(await tasksOf("review")).toEqual([]);
  });

  it("rejects a PR whose base is another repository", async () => {
    github.addPullRequest({ ...OPENED, baseRepositoryId: 3003 });

    const response = await deliver(t, pullRequestEvent(OPENED));

    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({
      outcome: "rejected",
      reason: "pull request does not target this repository",
    });
    expect(await tasksOf("review")).toEqual([]);
  });

  it.each(["reopened", "ready_for_review", "synchronize"])(
    "admits the current head when a PR is %s",
    async (action) => {
      const response = await deliver(t, pullRequestEvent(OPENED, { action }));

      expect(response.status).toBe(202);
      const [review] = await tasksOf("review");
      expect(review?.request).toMatchObject({
        requestId: REVIEW_KEY,
        subject: { webhook: { action } },
      });
    },
  );

  it.each(["reopened", "synchronize"])("defers a draft that is %s", async (action) => {
    github.addPullRequest({ ...OPENED, draft: true });

    const response = await deliver(t, pullRequestEvent(OPENED, { action }));

    expect(await response.json()).toMatchObject({ reason: "draft deferred until ready" });
    expect(await tasksOf("review")).toEqual([]);
  });

  it.each(["closed", "labeled", "edited", "converted_to_draft"])(
    "does not admit work for action %s",
    async (action) => {
      const response = await deliver(t, pullRequestEvent(OPENED, { action }));

      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        outcome: "ignored",
        reason: `action ${action} not handled`,
      });
      expect(await tasksOf("review")).toEqual([]);
      expect(github.calls).toEqual([]);
    },
  );

  it("answers GitHub's signed ping and ignores other signed events", async () => {
    const ping = await deliver(t, { zen: "Keep it logically awesome." }, { event: "ping" });
    const push = await deliver(t, { ref: "refs/heads/main" }, { event: "push" });

    expect([ping.status, push.status]).toEqual([200, 200]);
    expect(await ping.json()).toEqual({ outcome: "ignored", reason: "ping" });
    expect(await push.json()).toEqual({ outcome: "ignored", reason: "event not handled" });
    expect(await tasksOf("review")).toEqual([]);
    expect(github.calls).toEqual([]);
  });

  it("rejects a malformed pull_request payload", async () => {
    const response = await deliver(t, { action: "opened" });

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      outcome: "rejected",
      reason: "malformed pull_request payload",
    });
  });

  it("admits a fork PR through the base repository without fork access", async () => {
    const fork = {
      ...OPENED,
      number: 31,
      headRef: "patch-1",
      fork: { fullName: "contributor/web", id: 5005 },
    };
    github.addPullRequest(fork);

    const response = await deliver(t, pullRequestEvent(fork));

    expect(response.status).toBe(202);
    const [review] = await tasksOf("review");
    expect(review?.request.subject.repository).toMatchObject({ id: 1001, fullName: "acme/web" });
    expect(review?.request.subject.pullRequest).toMatchObject({
      number: 31,
      head: { sha: HEAD, ref: "patch-1", repositoryFullName: "contributor/web" },
      fromFork: true,
      checkoutRef: "refs/pull/31/head",
    });
    const tokenRequests = github.calls.filter((call) => call.path.endsWith("/access_tokens"));
    for (const call of tokenRequests) {
      expect(call.body).toEqual({ repository_ids: [1001], permissions: READ_ONLY });
    }
    expect(github.calls.some((call) => call.path.includes("contributor"))).toBe(false);
  });
});

describe("following the latest PR snapshot", () => {
  const NEXT = "c".repeat(40);
  const LATEST = "d".repeat(40);

  it("admits one task of each kind for a head whatever events and deliveries describe it", async () => {
    const responses = await Promise.all(
      ["opened", "synchronize", "ready_for_review", "reopened", "synchronize"].map((action, n) =>
        deliver(t, pullRequestEvent(OPENED, { action }), { deliveryId: `delivery-${n}` }),
      ),
    );

    expect(responses.map((response) => response.status)).toEqual([202, 202, 202, 202, 202]);
    for (const kind of ["review", "explain"] as const) {
      const tasks = await tasksOf(kind);
      expect(tasks).toHaveLength(1);
      expect(tasks[0]?.state).toBe("ready");
      expect(await eventsOf(tasks[0]?._id)).toEqual([expect.objectContaining({ type: "created" })]);
    }
  });

  it.each(["review", "explain"] as const)(
    "cancels the unclaimed %s task of an older head when commits arrive, and marks it",
    async (kind) => {
      await deliver(t, pullRequestEvent(OPENED));
      pushHead(NEXT);

      const response = await deliver(t, pullRequestEvent(OPENED, { action: "synchronize" }));

      expect(response.status).toBe(202);
      const current = await taskFor(kind, NEXT);
      const obsolete = await taskFor(kind, HEAD);
      const body = (await response.json()) as { superseded: string[] };
      expect(body).toMatchObject({ outcome: "admitted" });
      expect(body.superseded).toContain(obsolete?._id);
      expect(current?.state).toBe("ready");
      expect(current?.supersededBy).toBeUndefined();
      expect(obsolete).toMatchObject({
        state: "canceled",
        supersededBy: { version: NEXT, task: current?._id },
      });
      expect(await eventsOf(obsolete?._id)).toEqual([
        expect.objectContaining({ type: "created" }),
        expect.objectContaining({
          type: "superseded",
          data: { version: NEXT, task: current?._id },
        }),
        expect.objectContaining({
          type: "canceled",
          data: { reason: `superseded by version ${NEXT}` },
        }),
      ]);
    },
  );

  it("cancels a claimed task of an older head and ends the holder's claim", async () => {
    await deliver(t, pullRequestEvent(OPENED));
    const { agent, key } = await machineKeyFor(t, "laptop", "reviewer");
    const held = await claimAs(t, {
      taskId: (await taskFor("review", HEAD))?._id as Id<"tasks">,
      machineKey: key,
      agent,
    });
    pushHead(NEXT);

    await deliver(t, pullRequestEvent(OPENED, { action: "synchronize" }));

    const obsolete = await taskFor("review", HEAD);
    expect(obsolete?.state).toBe("canceled");
    expect(obsolete?.claim).toBeUndefined();
    expect((await eventsOf(obsolete?._id)).at(-1)).toMatchObject({
      type: "canceled",
      agent,
      epoch: held.epoch,
    });
    expect(
      await refusalOf(
        t.mutation(api.board.renew, {
          machineKey: key,
          taskId: held.taskId,
          epoch: held.epoch,
          leaseMs: 5 * MINUTE,
        }),
      ),
    ).toEqual({ code: "claim-lost", reason: "the task was canceled" });
  });

  it("ends the open attempt of a superseded claimed task as lost", async () => {
    await deliver(t, pullRequestEvent(OPENED));
    const { agent, key } = await machineKeyFor(t, "laptop", "reviewer");
    const held = await claimAs(t, {
      taskId: (await taskFor("review", HEAD))?._id as Id<"tasks">,
      machineKey: key,
      agent,
    });
    const { attemptId } = await t.mutation(api.board.startAttempt, {
      machineKey: key,
      taskId: held.taskId,
      epoch: held.epoch,
    });
    pushHead(NEXT);

    await deliver(t, pullRequestEvent(OPENED, { action: "synchronize" }));

    const events = await eventsOf(held.taskId);
    expect(events.map((event) => event.type)).toEqual([
      "created",
      "claimed",
      "attempt-started",
      "superseded",
      "attempt-ended",
      "canceled",
    ]);
    expect(events.find((event) => event.type === "attempt-ended")).toEqual({
      type: "attempt-ended",
      agent,
      epoch: held.epoch,
      data: {
        attemptId,
        outcome: "lost",
        cause: `superseded by version ${NEXT}`,
        sessions: [],
      },
    });
  });

  it.each(["review", "explain"] as const)(
    "marks a completed %s task of an older head without canceling it",
    async (kind) => {
      await deliver(t, pullRequestEvent(OPENED));
      const completed = await taskFor(kind, HEAD);
      await t.run((ctx) => ctx.db.patch(completed?._id as Id<"tasks">, { state: "completed" }));
      pushHead(NEXT);

      const response = await deliver(t, pullRequestEvent(OPENED, { action: "synchronize" }));

      expect(response.status).toBe(202);
      const marked = await taskFor(kind, HEAD);
      expect(marked).toMatchObject({ state: "completed", supersededBy: { version: NEXT } });
      expect((await eventsOf(marked?._id)).map((event) => event.type)).toEqual([
        "created",
        "superseded",
      ]);
    },
  );

  it("supersedes only the kind's own tasks", async () => {
    await deliver(t, pullRequestEvent(OPENED));
    pushHead(NEXT);

    await deliver(t, pullRequestEvent(OPENED, { action: "synchronize" }));

    expect((await taskFor("review", HEAD))?.supersededBy?.task).toBe(
      (await taskFor("review", NEXT))?._id,
    );
    expect((await taskFor("explain", HEAD))?.supersededBy?.task).toBe(
      (await taskFor("explain", NEXT))?._id,
    );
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
      vi.useFakeTimers();
      github.install(77, [OPENED.repositoryId], { metadata: "read", pull_requests: "write" });
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it("schedules the dismissal of the App's approval of an older head once a push supersedes it", async () => {
      await deliver(t, pullRequestEvent(OPENED));
      approve(`${APP_SLUG}[bot]`, HEAD);
      approve("alice", HEAD);
      pushHead(NEXT);

      const response = await deliver(t, pullRequestEvent(OPENED, { action: "synchronize" }));

      expect(response.status).toBe(202);
      expect(reviewStates()).toEqual([
        [HEAD, "APPROVED"],
        [HEAD, "APPROVED"],
      ]);
      await t.finishAllScheduledFunctions(vi.runAllTimers);
      const [app, person] = github.reviews("acme/web", OPENED.number);
      expect(app?.state).toBe("DISMISSED");
      expect(app?.dismissal).toContain(`The PR moved to \`${NEXT.slice(0, 7)}\``);
      expect(person?.state).toBe("APPROVED");
    });

    it("keeps the App's approval of the current head, and asks for no write access to keep it", async () => {
      await deliver(t, pullRequestEvent(OPENED));
      approve(`${APP_SLUG}[bot]`, HEAD);
      await deliver(t, pullRequestEvent(OPENED, { action: "synchronize" }));
      await t.finishAllScheduledFunctions(vi.runAllTimers);

      expect(reviewStates()).toEqual([[HEAD, "APPROVED"]]);
      expect(github.calls.some((call) => call.path.endsWith("/reviews"))).toBe(false);

      pushHead(NEXT);
      approve(`${APP_SLUG}[bot]`, NEXT);
      await deliver(t, pullRequestEvent(OPENED, { action: "synchronize" }));
      await t.finishAllScheduledFunctions(vi.runAllTimers);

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

    it("schedules no dismissal when only explain tasks were superseded", async () => {
      await deliver(t, pullRequestEvent(OPENED));
      const review = await taskFor("review", HEAD);
      await t.run((ctx) =>
        ctx.db.patch(review?._id as Id<"tasks">, {
          supersededBy: { version: NEXT },
          state: "canceled",
        }),
      );
      approve(`${APP_SLUG}[bot]`, HEAD);
      pushHead(NEXT);

      await deliver(t, pullRequestEvent(OPENED, { action: "synchronize" }));
      await t.finishAllScheduledFunctions(vi.runAllTimers);

      expect((await taskFor("explain", HEAD))?.state).toBe("canceled");
      expect(reviewStates()).toEqual([[HEAD, "APPROVED"]]);
    });

    it("still admits the new head when GitHub refuses the dismissal", async () => {
      await deliver(t, pullRequestEvent(OPENED));
      approve(`${APP_SLUG}[bot]`, HEAD);
      github.dismissalFault = 403;
      pushHead(NEXT);

      const response = await deliver(t, pullRequestEvent(OPENED, { action: "synchronize" }));
      await t.finishAllScheduledFunctions(vi.runAllTimers);

      expect(response.status).toBe(202);
      expect(reviewStates()).toEqual([[HEAD, "APPROVED"]]);
      expect((await taskFor("review", NEXT))?.state).toBe("ready");
    });
  });

  it("does not let a late delivery for an older head revive or replace current work", async () => {
    await deliver(t, pullRequestEvent(OPENED));
    pushHead(NEXT);
    await deliver(t, pullRequestEvent(OPENED, { action: "synchronize" }));

    const late = await Promise.all([
      deliver(t, pullRequestEvent(OPENED, { action: "opened" })),
      deliver(t, pullRequestEvent(OPENED, { action: "ready_for_review" })),
    ]);

    const current = await taskFor("review", NEXT);
    for (const response of late) {
      expect(await response.json()).toMatchObject({ outcome: "admitted", taskId: current?._id });
    }
    expect(current?.state).toBe("ready");
    expect((await taskFor("review", HEAD))?.state).toBe("canceled");
    expect(await tasksOf("review")).toHaveLength(2);
  });

  it("supersedes the work a delivery admitted when the head moves while it runs", async () => {
    github.afterPullRequestRead = (reads) => {
      if (reads === 1) pushHead(NEXT);
    };

    const stale = await deliver(t, pullRequestEvent(OPENED, { action: "opened" }));

    expect(stale.status).toBe(200);
    const obsolete = await taskFor("review", HEAD);
    expect(await stale.json()).toMatchObject({
      outcome: "superseded",
      taskId: obsolete?._id,
      supersededBy: NEXT,
    });
    expect(obsolete).toMatchObject({ state: "canceled", supersededBy: { version: NEXT } });
    expect(obsolete?.supersededBy?.task).toBeUndefined();
    expect((await taskFor("explain", HEAD))?.state).toBe("canceled");

    const current = await deliver(t, pullRequestEvent(OPENED, { action: "synchronize" }));
    expect(current.status).toBe(202);
    expect((await taskFor("review", NEXT))?.state).toBe("ready");
  });

  it("never lets a delivery that read an older head supersede newer work", async () => {
    let newer: Response | undefined;
    github.afterPullRequestRead = async (reads) => {
      if (reads !== 1) return;
      pushHead(NEXT);
      newer = await deliver(t, pullRequestEvent(OPENED, { action: "synchronize" }));
    };

    const older = await deliver(t, pullRequestEvent(OPENED, { action: "opened" }));

    expect(newer?.status).toBe(202);
    for (const kind of ["review", "explain"] as const) {
      const current = await taskFor(kind, NEXT);
      expect(current?.state).toBe("ready");
      expect(current?.supersededBy).toBeUndefined();
      expect((await taskFor(kind, HEAD))?.state).toBe("canceled");
    }
    expect(await older.json()).toMatchObject({
      outcome: "superseded",
      taskId: (await taskFor("review", HEAD))?._id,
    });
  });

  it("keeps exactly the latest head open when deliveries for several pushes race", async () => {
    await deliver(t, pullRequestEvent(OPENED));
    pushHead(NEXT);
    const forNext = deliver(t, pullRequestEvent(OPENED, { action: "synchronize" }));
    pushHead(LATEST);
    const forLatest = deliver(t, pullRequestEvent(OPENED, { action: "synchronize" }));
    await Promise.all([forNext, forLatest]);
    await deliver(t, pullRequestEvent(OPENED, { action: "synchronize" }));

    for (const kind of ["review", "explain"] as const) {
      const tasks = await tasksOf(kind);
      const open = tasks.filter((task) => ["ready", "claimed"].includes(task.state));
      expect(open.map((task) => task.version)).toEqual([LATEST]);
      for (const task of tasks) {
        if (task.version !== LATEST) expect(task.supersededBy?.version).toBe(LATEST);
      }
    }
  });

  it("supersedes old work when commits land on a PR converted back to draft", async () => {
    await deliver(t, pullRequestEvent(OPENED));
    github.addPullRequest({ ...OPENED, headSha: NEXT, draft: true });

    const response = await deliver(t, pullRequestEvent(OPENED, { action: "synchronize" }));

    const review = await taskFor("review", HEAD);
    const explain = await taskFor("explain", HEAD);
    expect(await response.json()).toMatchObject({
      outcome: "ignored",
      reason: "draft deferred until ready",
      superseded: expect.arrayContaining([review?._id, explain?._id]),
    });
    for (const task of [review, explain]) {
      expect(task).toMatchObject({ state: "canceled", supersededBy: { version: NEXT } });
      expect(task?.supersededBy?.task).toBeUndefined();
    }
    expect(await tasksOf("review")).toHaveLength(1);
    expect(await tasksOf("explain")).toHaveLength(1);
  });

  it("follows a fork PR's new head through the base repository only", async () => {
    const fork = {
      ...OPENED,
      number: 31,
      headRef: "patch-1",
      fork: { fullName: "contributor/web", id: 5005 },
    };
    github.addPullRequest(fork);
    await deliver(t, pullRequestEvent(fork));
    pushHead(NEXT, fork);

    const response = await deliver(t, pullRequestEvent(fork, { action: "synchronize" }));

    expect(response.status).toBe(202);
    expect((await taskFor("review", NEXT))?.request.subject.pullRequest).toMatchObject({
      fromFork: true,
      head: { sha: NEXT, repositoryFullName: "contributor/web" },
    });
    expect((await taskFor("review", HEAD))?.state).toBe("canceled");
    expect(github.calls.some((call) => call.path.includes("contributor"))).toBe(false);
  });

  it("does not silently reopen a head that returns after it was superseded", async () => {
    await deliver(t, pullRequestEvent(OPENED));
    pushHead(NEXT);
    await deliver(t, pullRequestEvent(OPENED, { action: "synchronize" }));
    pushHead(HEAD);

    const response = await deliver(t, pullRequestEvent(OPENED, { action: "synchronize" }));

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      outcome: "ignored",
      reason:
        "the review task of this head was canceled earlier; a new push requests another; " +
        "the explain task of this head was canceled earlier; a new push requests another",
    });
    expect((await taskFor("review", NEXT))?.supersededBy?.version).toBe(HEAD);
    expect((await taskFor("review", HEAD))?.state).toBe("canceled");
  });

  it("leaves tasks of the head that is current alone when the PR closed meanwhile", async () => {
    await deliver(t, pullRequestEvent(OPENED));
    pushHead(NEXT);
    let reads = 0;
    github.afterPullRequestRead = () => {
      reads += 1;
      if (reads === 1) github.updatePullRequest("acme/web", 12, { state: "closed" });
    };

    const response = await deliver(t, pullRequestEvent(OPENED, { action: "synchronize" }));

    expect(response.status).toBe(202);
    expect((await taskFor("review", HEAD))?.state).toBe("ready");
    expect((await taskFor("review", NEXT))?.state).toBe("ready");
  });
});

describe("review retry", () => {
  const reopen = () => deliver(t, pullRequestEvent(OPENED, { action: "reopened" }));

  async function fail(kind: TaskKind) {
    const tasks = (await tasksOf(kind)).filter((task) => task.state === "ready");
    await t.run(async (ctx) => {
      for (const task of tasks) {
        await ctx.db.patch(task._id, {
          state: "failed",
          failure: { reason: "attempts exhausted" },
        });
      }
    });
  }

  const keys = async (kind: TaskKind) => (await tasksOf(kind)).map((task) => task.key);

  it.each(["review", "explain"] as const)(
    "never retries a failed %s task on its own, and says how to retry while the other kind stays admitted",
    async (kind) => {
      await deliver(t, pullRequestEvent(OPENED));
      await fail(kind);

      for (const action of ["opened", "synchronize", "ready_for_review"]) {
        const response = await deliver(t, pullRequestEvent(OPENED, { action }));
        expect(response.status).toBe(202);
        expect(await response.json()).toMatchObject({
          outcome: "admitted",
          requestId: REVIEW_KEY,
          explainRequestId: EXPLAIN_KEY,
          notes: [
            `the ${kind} task of this head failed; close and reopen the pull request to retry`,
          ],
        });
      }
      expect(await keys(kind)).toEqual([kind === "review" ? REVIEW_KEY : EXPLAIN_KEY]);
    },
  );

  it("ignores the delivery when every kind's task of this head failed", async () => {
    await deliver(t, pullRequestEvent(OPENED));
    await fail("review");
    await fail("explain");

    const response = await deliver(t, pullRequestEvent(OPENED, { action: "synchronize" }));

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      outcome: "ignored",
      reason:
        "the review task of this head failed; close and reopen the pull request to retry; " +
        "the explain task of this head failed; close and reopen the pull request to retry",
    });
  });

  it("admits a retry of the failed review with the next retry suffix when the PR is reopened", async () => {
    await deliver(t, pullRequestEvent(OPENED));
    await fail("review");

    const response = await reopen();

    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({
      outcome: "admitted",
      requestId: `${REVIEW_KEY}:retry-1`,
      explainRequestId: EXPLAIN_KEY,
    });
    const retry = (await tasksOf("review")).find((task) => task.retry === 1);
    expect(retry).toMatchObject({
      key: `${REVIEW_KEY}:retry-1`,
      request: { requestId: `${REVIEW_KEY}:retry-1` },
      version: HEAD,
      state: "ready",
    });
    expect(await keys("review")).toEqual([REVIEW_KEY, `${REVIEW_KEY}:retry-1`]);
    expect(await keys("explain")).toEqual([EXPLAIN_KEY]);
    expect(await eventsOf(retry?._id)).toEqual([expect.objectContaining({ type: "created" })]);
  });

  it("retries only the failed explain task when the PR is reopened", async () => {
    await deliver(t, pullRequestEvent(OPENED));
    await fail("explain");

    const response = await reopen();

    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({
      outcome: "admitted",
      requestId: REVIEW_KEY,
      explainRequestId: `${EXPLAIN_KEY}:retry-1`,
    });
    expect(await keys("review")).toEqual([REVIEW_KEY]);
    expect(await keys("explain")).toEqual([EXPLAIN_KEY, `${EXPLAIN_KEY}:retry-1`]);
    expect((await tasksOf("explain")).at(-1)).toMatchObject({ retry: 1, state: "ready" });
  });

  it("answers every later delivery for the head with its latest task", async () => {
    await deliver(t, pullRequestEvent(OPENED));
    await fail("review");
    await reopen();

    for (const send of [reopen, () => deliver(t, pullRequestEvent(OPENED))]) {
      const response = await send();
      expect(response.status).toBe(202);
      expect(await response.json()).toMatchObject({
        outcome: "admitted",
        requestId: `${REVIEW_KEY}:retry-1`,
      });
    }
    expect(await tasksOf("review")).toHaveLength(2);
  });

  it("numbers each further retry after another failure", async () => {
    await deliver(t, pullRequestEvent(OPENED));
    await fail("review");
    await reopen();
    await fail("review");

    const response = await reopen();

    expect(await response.json()).toMatchObject({
      outcome: "admitted",
      requestId: `${REVIEW_KEY}:retry-2`,
    });
  });

  it("does not retry a task that did not fail when the PR is reopened", async () => {
    await deliver(t, pullRequestEvent(OPENED));

    const response = await reopen();

    expect(await response.json()).toMatchObject({
      outcome: "admitted",
      requestId: REVIEW_KEY,
      explainRequestId: EXPLAIN_KEY,
    });
    expect(await tasksOf("review")).toHaveLength(1);
    expect(await tasksOf("explain")).toHaveLength(1);
  });

  it("supersedes a retry when commits arrive, like any task of an older head", async () => {
    await deliver(t, pullRequestEvent(OPENED));
    await fail("review");
    await reopen();
    pushHead("c".repeat(40));

    await deliver(t, pullRequestEvent(OPENED, { action: "synchronize" }));

    const retry = (await tasksOf("review")).find((task) => task.retry === 1);
    expect(retry).toMatchObject({ state: "canceled", supersededBy: { version: "c".repeat(40) } });
    const failed = (await tasksOf("review")).find((task) => task.key === REVIEW_KEY);
    expect(failed).toMatchObject({ state: "failed", supersededBy: { version: "c".repeat(40) } });
  });
});

describe("requirement references", () => {
  async function admittedRequirements(body: string | null) {
    github.addPullRequest({ ...OPENED, body });
    const response = await deliver(t, pullRequestEvent(OPENED));
    expect(response.status).toBe(202);
    const [review] = await tasksOf("review");
    const [explain] = await tasksOf("explain");
    expect(explain?.request.subject.requirements).toEqual(review?.request.subject.requirements);
    return review?.request.subject.requirements;
  }

  it("keeps issues the PR closes and links it labels as specifications", async () => {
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

describe("repository policy and installation access", () => {
  it("rejects a repository the factory does not enable, before calling GitHub", async () => {
    const other = { ...OPENED, repo: "secret-project", repositoryId: 2002 };
    github.install(77, [OPENED.repositoryId, other.repositoryId]);
    github.addPullRequest(other);

    const response = await deliver(t, pullRequestEvent(other));

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({
      outcome: "rejected",
      reason: "repository not enabled",
    });
    expect(await tasksOf("review")).toEqual([]);
    expect(github.calls).toEqual([]);
  });

  it("admits any repository of an account enabled with owner/*, and no other account's", async () => {
    const other = { ...OPENED, repo: "new-service", repositoryId: 2003 };
    const elsewhere = { ...OPENED, owner: "acme-evil", repositoryId: 2004 };
    github.install(77, [OPENED.repositoryId, other.repositoryId]);
    github.install(78, [elsewhere.repositoryId]);
    github.addPullRequest(other);
    github.addPullRequest(elsewhere);
    connectGitHubDouble(github, { GITHUB_ALLOWED_REPOSITORIES: "acme/*" });

    const admitted = await deliver(t, pullRequestEvent(other));
    const refused = await deliver(t, pullRequestEvent(elsewhere, { installationId: 78 }));

    expect(admitted.status).toBe(202);
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ reason: "repository not enabled" });
    expect(
      (await tasksOf("review")).map((task) => task.request.subject.repository.fullName),
    ).toEqual(["acme/new-service"]);
  });

  it("rejects an enabled repository the App installation was not granted", async () => {
    github.install(77, [9999]);

    const response = await deliver(t, pullRequestEvent(OPENED));

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({
      outcome: "rejected",
      reason: "installation lacks access to the pull request",
    });
    expect(await tasksOf("review")).toEqual([]);
  });

  it("rejects a delivery naming an installation that does not exist", async () => {
    const response = await deliver(t, pullRequestEvent(OPENED, { installationId: 5150 }));

    expect(response.status).toBe(403);
    expect(await tasksOf("review")).toEqual([]);
  });

  it("asks GitHub only for read access to pull requests and metadata of the one repository", async () => {
    await deliver(t, pullRequestEvent(OPENED));

    expect(github.calls[0]).toEqual({
      method: "POST",
      path: "/app/installations/77/access_tokens",
      query: "",
      body: { repository_ids: [1001], permissions: READ_ONLY },
    });
  });

  it("treats GitHub rate limiting as retryable, not as missing access", async () => {
    github.rateLimited = true;

    const response = await deliver(t, pullRequestEvent(OPENED));

    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({
      outcome: "failed",
      reason: expect.stringMatching(/^GitHub unavailable \(.*\); retry the delivery$/),
    });
    expect(await tasksOf("review")).toEqual([]);
  });

  it("reports a GitHub outage as a failed delivery without creating work", async () => {
    github.outage = 503;

    const response = await deliver(t, pullRequestEvent(OPENED));

    expect(response.status).toBe(503);
    expect(await tasksOf("review")).toEqual([]);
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
  ])("rejects %s", async (_label, options) => {
    const response = await deliver(t, undefined, options);

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ outcome: "rejected", reason: "invalid signature" });
    expect(await tasksOf("review")).toEqual([]);
    expect(github.calls).toEqual([]);
  });

  it("verifies the original bytes, not a re-serialization of them", async () => {
    const spaced = JSON.stringify(pullRequestEvent(OPENED), null, 4);

    const response = await deliver(t, undefined, { body: spaced });

    expect(response.status).toBe(202);
  });

  it.each([
    ["missing", null],
    ["malformed", "not a delivery id!"],
  ])("rejects a %s delivery id", async (_label, deliveryId) => {
    const response = await deliver(t, pullRequestEvent(OPENED), { deliveryId });

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ outcome: "rejected", reason: "missing delivery id" });
    expect(await tasksOf("review")).toEqual([]);
    expect(github.calls).toEqual([]);
  });

  it("refuses a body over 5 MiB without reading GitHub", async () => {
    const oversized = JSON.stringify({
      ...pullRequestEvent(OPENED),
      padding: "x".repeat(5 * 1024 * 1024),
    });

    const response = await deliver(t, undefined, { body: oversized });

    expect(response.status).toBe(413);
    expect(await response.json()).toEqual({ outcome: "rejected", reason: "payload too large" });
    expect(github.calls).toEqual([]);
  });
});

describe("credentials stay in the hub", () => {
  it("keeps App, webhook and installation credentials out of tasks, events and logs", async () => {
    const logged: unknown[] = [];
    for (const level of ["log", "info", "warn", "error"] as const) {
      vi.spyOn(console, level).mockImplementation((...entry) => logged.push(entry));
    }

    await deliver(t, pullRequestEvent(OPENED));

    const stored = await t.run(async (ctx) => ({
      tasks: await ctx.db.query("tasks").collect(),
      events: await ctx.db.query("taskEvents").collect(),
    }));
    const published = JSON.stringify({ stored, logged });
    const keyBody = github.privateKey.split("\n")[1] ?? "unreachable";
    expect(github.mintedTokens.length).toBeGreaterThan(0);
    for (const secret of [WEBHOOK_SECRET, keyBody, ...github.mintedTokens]) {
      expect(published).not.toContain(secret);
    }
    vi.restoreAllMocks();
  });

  it.each([
    "GITHUB_APP_ID",
    "GITHUB_APP_PRIVATE_KEY",
    "GITHUB_WEBHOOK_SECRET",
    "GITHUB_ALLOWED_REPOSITORIES",
  ] as const)("fails visibly, naming only the setting, when %s is missing", async (name) => {
    connectGitHubDouble(github, { [name]: undefined });

    const response = await deliver(t, pullRequestEvent(OPENED));

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({
      outcome: "failed",
      reason: `hub misconfigured: ${name} is not set`,
    });
    expect(await tasksOf("review")).toEqual([]);
    expect(github.calls).toEqual([]);
  });

  it("names an invalid setting without its value", async () => {
    connectGitHubDouble(github, { GITHUB_ALLOWED_REPOSITORIES: "secret-value-*" });

    const response = await deliver(t, pullRequestEvent(OPENED));

    expect(response.status).toBe(500);
    const body = JSON.stringify(await response.json());
    expect(body).toContain("GITHUB_ALLOWED_REPOSITORIES must list owner/name or owner/* entries");
    expect(body).not.toContain("secret-value");
  });

  it("names an unusable App private key without its value", async () => {
    connectGitHubDouble(github, { GITHUB_APP_PRIVATE_KEY: "not-a-pem-key-value" });

    const response = await deliver(t, pullRequestEvent(OPENED));

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({
      outcome: "failed",
      reason: "hub misconfigured: GITHUB_APP_PRIVATE_KEY is not a usable PEM private key.",
    });
  });

  it("treats GitHub refusing the App's key as misconfiguration, not a rejected delivery", async () => {
    const otherKey = generateKeyPairSync("rsa", { modulusLength: 2048 })
      .privateKey.export({ type: "pkcs1", format: "pem" })
      .toString();
    connectGitHubDouble(github, { GITHUB_APP_PRIVATE_KEY: otherKey });

    const response = await deliver(t, pullRequestEvent(OPENED));

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({
      outcome: "failed",
      reason: "hub misconfigured: GitHub rejected the App credentials.",
    });
  });
});

describe("the webhook deadline", () => {
  const config = () =>
    gitHubConfig({
      GITHUB_APP_ID: github.appId,
      GITHUB_APP_PRIVATE_KEY: github.privateKey,
      GITHUB_WEBHOOK_SECRET: WEBHOOK_SECRET,
      GITHUB_ALLOWED_REPOSITORIES: "acme/web",
    });
  const request = () =>
    new Request("https://hub.test/github/webhook", deliveryInit(pullRequestEvent(OPENED)));
  const admitTaskCommand = () => Promise.reject(new Error("no task command in this test"));

  it("gives the admission 8 s from the delivery's arrival", async () => {
    const deadlines: number[] = [];
    const handler = createWebhookHandler({
      config,
      now: () => 1_000_000,
      log: () => {},
      admitTaskCommand,
      admit: async (_intake, deadlineAt) => {
        deadlines.push(deadlineAt);
        return { status: 202, outcome: "admitted", details: {} };
      },
    });

    await handler(request());

    expect(deadlines).toEqual([1_008_000]);
  });

  it("answers GitHub in time when the admission does not finish", async () => {
    const handler = createWebhookHandler({
      config,
      deadlineMs: 300,
      log: () => {},
      admitTaskCommand,
      admit: () => new Promise(() => {}),
    });
    const started = performance.now();

    const response = await handler(request());

    expect(performance.now() - started).toBeLessThan(2_000);
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      outcome: "failed",
      reason: "admission did not finish in time; retry the delivery",
    });
  });
});
