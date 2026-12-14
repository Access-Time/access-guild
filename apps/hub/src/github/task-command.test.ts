import type { TaskKind } from "@access-guild/contracts/agent-roles";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api, internal } from "../../convex/_generated/api.js";
import type { Doc, Id } from "../../convex/_generated/dataModel.js";
import { deliver, issueCommentEvent, pullRequestEvent } from "../../testing/deliveries.ts";
import {
  APP_SLUG,
  type GitHubDouble,
  gitHubDouble,
  type PullRequestFixture,
  type RepositoryRole,
} from "../../testing/github-double.ts";
import { connectGitHubDouble, disconnectGitHubDouble } from "../../testing/github-environment.ts";
import { type HubTest, hubTest, machineKeyFor } from "../../testing/hub.ts";
import type { AdmissionBoard } from "./admission.ts";
import { appJwtSigner } from "./app-jwt.ts";
import { GitHubApp } from "./github-app.ts";
import { gitHubConfig } from "./github-config.ts";
import { admitTaskCommand } from "./task-command.ts";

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
const REPOSITORY = "acme/web";
const SUBJECT_KEY = "github:1001:pr:12";
const MAINTAINER = "maintainer";

let github: GitHubDouble;
let t: HubTest;

beforeEach(() => {
  github = gitHubDouble();
  github.install(77, [OPENED.repositoryId], {
    metadata: "read",
    pull_requests: "write",
    issues: "read",
  });
  github.addPullRequest(OPENED);
  github.grantRole(REPOSITORY, MAINTAINER, "write");
  connectGitHubDouble(github);
  t = hubTest();
});

afterEach(() => {
  disconnectGitHubDouble();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function tasksOf(kind: TaskKind): Promise<Doc<"tasks">[]> {
  return t.run(async (ctx) =>
    (await ctx.db.query("tasks").collect()).filter((task) => task.kind === kind),
  );
}

function endTasks(
  state: "completed" | "failed",
  which: (task: Doc<"tasks">) => boolean = (task) => task.state === "ready",
): Promise<void> {
  return t.run(async (ctx) => {
    for (const task of await ctx.db.query("tasks").collect()) {
      if (!which(task)) continue;
      await ctx.db.patch(
        task._id,
        state === "failed" ? { state, failure: { reason: "attempts exhausted" } } : { state },
      );
    }
  });
}

function comment(
  body = "/review",
  sender = MAINTAINER,
): { id: number; body: string; sender: string } {
  const id = github.addIssueComment(REPOSITORY, OPENED.number, { body, login: sender });
  return { id, body, sender };
}

function manualKey(commentId: number, head = HEAD): string {
  return `${SUBJECT_KEY}@${head}:manual:${commentId}`;
}

describe("a /review command from a person with write access", () => {
  it("admits a manual review of the current head and puts 👀 on the command comment", async () => {
    const command = comment();

    const response = await deliver(t, issueCommentEvent(OPENED, command), {
      event: "issue_comment",
      deliveryId: "comment-delivery-1",
    });

    expect(response.status).toBe(202);
    const [review] = await tasksOf("review");
    expect(await response.json()).toMatchObject({
      outcome: "admitted",
      taskId: review?._id,
      requestId: manualKey(command.id),
    });
    expect(review).toMatchObject({
      kind: "review",
      key: manualKey(command.id),
      subjectKey: SUBJECT_KEY,
      version: HEAD,
      state: "ready",
      request: {
        requestId: manualKey(command.id),
        trigger: { kind: "manual", commentId: command.id, sender: MAINTAINER },
        subject: {
          webhook: {
            event: "issue_comment",
            action: "created",
            deliveryId: "comment-delivery-1",
            installationId: 77,
          },
          pullRequest: {
            number: 12,
            head: { sha: HEAD, ref: "feature" },
            base: { sha: BASE, ref: "main" },
          },
        },
      },
    });
    expect(await tasksOf("explain")).toEqual([]);
    expect(github.commentReactions(REPOSITORY, command.id)).toEqual([
      { content: "eyes", login: `${APP_SLUG}[bot]` },
    ]);
  });
});

describe("the description a /review command admits", () => {
  it("takes the description as it is at the command, after an edit since the push", async () => {
    github.addPullRequest({ ...OPENED, title: "Retry", body: "Retry failed payments." });
    await deliver(t, pullRequestEvent(OPENED));
    await endTasks("completed");
    const edited = "Retry failed payments.\n\n## Spec\n\nRetry a failed payment three times.";
    github.updatePullRequest(REPOSITORY, OPENED.number, {
      title: "Retry failed payments",
      body: edited,
    });
    const command = comment();

    await deliver(t, issueCommentEvent(OPENED, command), { event: "issue_comment" });

    const manual = (await tasksOf("review")).find((task) => task.key === manualKey(command.id));
    expect(manual?.request.subject).toMatchObject({
      description: { title: "Retry failed payments", body: edited },
      spec: "Retry a failed payment three times.",
    });
  });
});

function manualExplainKey(commentId: number, head = HEAD): string {
  return `${SUBJECT_KEY}@${head}:manual:${commentId}:explain`;
}

describe("a /review command without a spec", () => {
  beforeEach(() => {
    github.addPullRequest({ ...OPENED, body: "Fix a typo in the footer." });
  });

  it("admits a manual review task from a person with write access", async () => {
    const command = comment();

    const response = await deliver(t, issueCommentEvent(OPENED, command), {
      event: "issue_comment",
    });

    expect(response.status).toBe(202);
    const [review] = await tasksOf("review");
    expect(review).toMatchObject({ key: manualKey(command.id), version: HEAD, state: "ready" });
    expect(review?.request.subject).not.toHaveProperty("spec");
  });

  it("starts nothing for a person without write access", async () => {
    github.grantRole(REPOSITORY, "stranger", "read");

    await deliver(t, issueCommentEvent(OPENED, comment("/review", "stranger")), {
      event: "issue_comment",
    });

    expect(await tasksOf("review")).toEqual([]);
  });
});

describe("a /explain command from a person with write access", () => {
  it("admits a manual explain task of the current head and puts 👀 on the command comment", async () => {
    const command = comment("/explain");

    const response = await deliver(t, issueCommentEvent(OPENED, command), {
      event: "issue_comment",
      deliveryId: "comment-delivery-3",
    });

    expect(response.status).toBe(202);
    const [explain] = await tasksOf("explain");
    expect(await response.json()).toMatchObject({
      outcome: "admitted",
      taskId: explain?._id,
      requestId: manualExplainKey(command.id),
    });
    expect(explain).toMatchObject({
      kind: "explain",
      key: manualExplainKey(command.id),
      subjectKey: SUBJECT_KEY,
      version: HEAD,
      state: "ready",
      request: {
        requestId: manualExplainKey(command.id),
        trigger: { kind: "manual", commentId: command.id, sender: MAINTAINER },
        subject: { webhook: { event: "issue_comment", deliveryId: "comment-delivery-3" } },
      },
    });
    expect(await tasksOf("review")).toEqual([]);
    expect(github.commentReactions(REPOSITORY, command.id)).toEqual([
      { content: "eyes", login: `${APP_SLUG}[bot]` },
    ]);
  });

  it("admits no second explain task when GitHub redelivers the same comment", async () => {
    const command = comment("/explain");

    const first = await sendCommand(command);
    const again = await sendCommand(command);

    expect(first.status).toBe(202);
    expect(again.status).toBe(202);
    const [explain] = await tasksOf("explain");
    expect(await again.json()).toMatchObject({
      outcome: "admitted",
      taskId: explain?._id,
      requestId: manualExplainKey(command.id),
    });
    expect(await tasksOf("explain")).toHaveLength(1);
    expect(github.commentReactions(REPOSITORY, command.id)).toHaveLength(1);
  });

  it("replies that an open explain task of the head waits for an agent, and admits no task", async () => {
    await deliver(t, pullRequestEvent(OPENED));
    const [automatic] = await tasksOf("explain");
    const command = comment("/explain");

    const response = await sendCommand(command);

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      outcome: "ignored",
      reason: "an explain task of this head is waiting for an agent",
      taskId: automatic?._id,
      reply: "posted",
    });
    expect((await tasksOf("explain")).map((task) => task.key)).toEqual([automatic?.key]);
    expect(botReplies()).toEqual([
      "> /explain\n\nA walkthrough of this head (`aaaaaaa`) is already waiting for an agent, so the hub starts no new walkthrough.",
    ]);
    expect(github.commentReactions(REPOSITORY, command.id)).toEqual([]);
  });

  it("replies that an open explain task of the head is running, and admits no task", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-10T10:00:00.000Z") });
    await deliver(t, pullRequestEvent(OPENED));
    const [automatic] = await tasksOf("explain");
    const { key: machineKey } = await machineKeyFor(t, "laptop", "explainer");
    await t.mutation(api.board.claim, {
      machineKey,
      taskId: automatic?._id as Id<"tasks">,
      deadlineMs: 30 * 60_000,
    });

    const response = await sendCommand(comment("/explain"));

    expect(await response.json()).toMatchObject({
      outcome: "ignored",
      reason: "an explain task of this head is running",
      taskId: automatic?._id,
    });
    expect(botReplies()).toEqual([
      "> /explain\n\nA walkthrough of this head (`aaaaaaa`) is already running. It started at 2026-12-10 10:00 UTC and ends by 2026-12-10 10:30 UTC at the latest, so the hub starts no new walkthrough.",
    ]);
  });

  it("admits a manual explain task after the explain task of the head completed", async () => {
    await deliver(t, pullRequestEvent(OPENED));
    await endTasks("completed");
    const command = comment("/explain");

    const response = await sendCommand(command);

    expect(response.status).toBe(202);
    expect((await tasksOf("explain")).map((task) => task.key)).toEqual([
      `${SUBJECT_KEY}@${HEAD}:automatic:explain`,
      manualExplainKey(command.id),
    ]);
  });

  it("does not admit a manual explain task of a closed PR, and replies with the reason", async () => {
    github.addPullRequest({ ...OPENED, state: "closed" });
    const command = comment("/explain");

    const response = await sendCommand(command);

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      outcome: "ignored",
      reason: "pull request not open",
      reply: "posted",
    });
    expect(await tasksOf("explain")).toEqual([]);
    expect(botReplies()).toEqual([
      "> /explain\n\nThis pull request is closed, so the hub starts no walkthrough. Reopen it to ask again.",
    ]);
    expect(github.commentReactions(REPOSITORY, command.id)).toEqual([]);
  });
});

describe("/review and /explain on one head", () => {
  it("admit one manual task of each kind, independently", async () => {
    const review = comment("/review");
    const explain = comment("/explain");

    const responses = [await sendCommand(review), await sendCommand(explain)];

    expect(responses.map((response) => response.status)).toEqual([202, 202]);
    expect((await tasksOf("review")).map((task) => task.key)).toEqual([manualKey(review.id)]);
    expect((await tasksOf("explain")).map((task) => task.key)).toEqual([
      manualExplainKey(explain.id),
    ]);
    expect(botReplies()).toEqual([]);
  });

  it("admits /explain while a review task of the head is open", async () => {
    await sendCommand(comment("/review"));
    await deliver(t, pullRequestEvent(OPENED));
    await endTasks("completed", (task) => task.kind === "explain");
    const command = comment("/explain");

    const response = await sendCommand(command);

    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({ requestId: manualExplainKey(command.id) });
  });

  it("supersedes only the older head's tasks of the command's kind", async () => {
    await deliver(t, pullRequestEvent(OPENED));
    const next = "c".repeat(40);
    github.addPullRequest({ ...OPENED, headSha: next });
    const command = comment("/explain");

    const response = await sendCommand(command);

    expect(response.status).toBe(202);
    expect((await tasksOf("explain")).map((task) => [task.version, task.state])).toEqual([
      [HEAD, "canceled"],
      [next, "ready"],
    ]);
    expect((await tasksOf("review")).map((task) => [task.version, task.state])).toEqual([
      [HEAD, "ready"],
    ]);
  });
});

function sendCommand(command: { id: number; body: string; sender: string }, deliveryId?: string) {
  return deliver(t, issueCommentEvent(OPENED, command), {
    event: "issue_comment",
    ...(deliveryId === undefined ? {} : { deliveryId }),
  });
}

describe("manual task keys", () => {
  it("gives a manual review its own key after the automatic review of the head was retried", async () => {
    await deliver(t, pullRequestEvent(OPENED));
    await endTasks("failed");
    await deliver(t, pullRequestEvent(OPENED, { action: "reopened" }));
    await endTasks("failed");
    const command = comment();

    const response = await sendCommand(command);

    expect(await response.json()).toMatchObject({
      outcome: "admitted",
      requestId: manualKey(command.id),
    });
    expect((await tasksOf("review")).map((task) => task.key)).toEqual([
      `${SUBJECT_KEY}@${HEAD}:automatic`,
      `${SUBJECT_KEY}@${HEAD}:automatic:retry-1`,
      manualKey(command.id),
    ]);
  });
});

describe("a review retry after a manual review", () => {
  it("retries the review when the last review task of the head was a failed manual review", async () => {
    await deliver(t, pullRequestEvent(OPENED));
    await endTasks("completed");
    const command = comment();
    await sendCommand(command);
    await endTasks("failed");

    const response = await deliver(t, pullRequestEvent(OPENED, { action: "reopened" }));

    expect(await response.json()).toMatchObject({
      outcome: "admitted",
      requestId: `${SUBJECT_KEY}@${HEAD}:automatic:retry-1`,
    });
    expect((await tasksOf("review")).map((task) => [task.key, task.state])).toEqual([
      [`${SUBJECT_KEY}@${HEAD}:automatic`, "completed"],
      [manualKey(command.id), "failed"],
      [`${SUBJECT_KEY}@${HEAD}:automatic:retry-1`, "ready"],
    ]);
  });

  it("retries nothing when a manual review completed after the automatic review failed", async () => {
    await deliver(t, pullRequestEvent(OPENED));
    await endTasks("failed");
    const command = comment();
    await sendCommand(command);
    await endTasks("completed");

    await deliver(t, pullRequestEvent(OPENED, { action: "reopened" }));

    expect((await tasksOf("review")).map((task) => [task.key, task.state])).toEqual([
      [`${SUBJECT_KEY}@${HEAD}:automatic`, "failed"],
      [manualKey(command.id), "completed"],
    ]);
  });
});

describe("admission of a manual review", () => {
  it("admits no second task when GitHub redelivers the same comment", async () => {
    const command = comment();

    const first = await sendCommand(command);
    const again = await sendCommand(command);

    expect(first.status).toBe(202);
    expect(again.status).toBe(202);
    const [review] = await tasksOf("review");
    expect(await again.json()).toMatchObject({
      outcome: "admitted",
      taskId: review?._id,
      requestId: manualKey(command.id),
    });
    expect(await tasksOf("review")).toHaveLength(1);
    expect(github.commentReactions(REPOSITORY, command.id)).toHaveLength(1);
  });

  it("admits a manual review of a draft PR", async () => {
    github.addPullRequest({ ...OPENED, draft: true });
    const command = comment();

    const response = await sendCommand(command);

    expect(response.status).toBe(202);
    expect((await tasksOf("review")).map((task) => task.key)).toEqual([manualKey(command.id)]);
  });

  it("lets a later push supersede the manual review", async () => {
    await sendCommand(comment());
    const next = "c".repeat(40);
    github.addPullRequest({ ...OPENED, headSha: next });

    await deliver(t, pullRequestEvent({ ...OPENED, headSha: next }, { action: "synchronize" }));

    const [manual] = (await tasksOf("review")).filter((task) => task.version === HEAD);
    expect(manual).toMatchObject({ state: "canceled", supersededBy: { version: next } });
  });

  it("answers superseded when the head moves while the command is admitted", async () => {
    const next = "c".repeat(40);
    github.afterPullRequestRead = (reads) => {
      if (reads === 1) github.addPullRequest({ ...OPENED, headSha: next });
    };
    const command = comment();

    const response = await sendCommand(command);

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ outcome: "superseded", supersededBy: next });
    const [review] = await tasksOf("review");
    expect(review).toMatchObject({ key: manualKey(command.id), state: "canceled" });
    expect(github.commentReactions(REPOSITORY, command.id)).toEqual([]);
  });

  it("still admits the manual review when GitHub refuses the 👀 reaction", async () => {
    github.reactionFault = 403;
    const command = comment();

    const response = await sendCommand(command);

    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({
      outcome: "admitted",
      requestId: manualKey(command.id),
      reaction: "failed: GitHub answered 403",
    });
    expect(github.commentReactions(REPOSITORY, command.id)).toEqual([]);
  });

  it("does not admit a manual review of a closed PR, and replies with the reason", async () => {
    github.addPullRequest({ ...OPENED, state: "closed" });
    const command = comment();

    const response = await sendCommand(command);

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      outcome: "ignored",
      reason: "pull request not open",
      reply: "posted",
    });
    expect(await tasksOf("review")).toEqual([]);
    expect(botReplies()).toEqual([
      "> /review\n\nThis pull request is closed, so the hub starts no review. Reopen it to ask again.",
    ]);
    expect(github.commentReactions(REPOSITORY, command.id)).toEqual([]);
  });

  it("rejects a PR whose base is another repository", async () => {
    github.addPullRequest({ ...OPENED, baseRepositoryId: 3003 });

    const response = await sendCommand(comment());

    expect(response.status).toBe(403);
    expect(await tasksOf("review")).toEqual([]);
  });
});

function botReplies(): string[] {
  return github
    .issueComments(REPOSITORY, OPENED.number)
    .filter((entry) => entry.login === `${APP_SLUG}[bot]`)
    .map((entry) => entry.body);
}

describe("an automatic task while a manual task of the head is open", () => {
  it("admits no second review task when the draft is marked ready", async () => {
    github.addPullRequest({ ...OPENED, draft: true });
    const command = comment();
    await sendCommand(command);
    github.addPullRequest(OPENED);

    const response = await deliver(t, pullRequestEvent(OPENED, { action: "ready_for_review" }));

    expect(response.status).toBe(202);
    expect((await tasksOf("review")).map((task) => task.key)).toEqual([manualKey(command.id)]);
    expect((await tasksOf("explain")).map((task) => task.key)).toEqual([
      `${SUBJECT_KEY}@${HEAD}:automatic:explain`,
    ]);
  });

  it("admits no second explain task when the draft is marked ready", async () => {
    github.addPullRequest({ ...OPENED, draft: true });
    const command = comment("/explain");
    await sendCommand(command);
    github.addPullRequest(OPENED);

    const response = await deliver(t, pullRequestEvent(OPENED, { action: "ready_for_review" }));

    expect(response.status).toBe(202);
    expect((await tasksOf("explain")).map((task) => task.key)).toEqual([
      `${manualKey(command.id)}:explain`,
    ]);
    expect((await tasksOf("review")).map((task) => task.key)).toEqual([
      `${SUBJECT_KEY}@${HEAD}:automatic`,
    ]);
  });

  it("admits the automatic review once the manual review has ended", async () => {
    github.addPullRequest({ ...OPENED, draft: true });
    const command = comment();
    await sendCommand(command);
    await endTasks("completed");
    github.addPullRequest(OPENED);

    await deliver(t, pullRequestEvent(OPENED, { action: "ready_for_review" }));

    expect((await tasksOf("review")).map((task) => task.key)).toEqual([
      manualKey(command.id),
      `${SUBJECT_KEY}@${HEAD}:automatic`,
    ]);
  });
});

describe("a /review command while a review task of the head is open", () => {
  it("replies that the open task waits for an agent, and admits no task", async () => {
    await deliver(t, pullRequestEvent(OPENED));
    const [automatic] = await tasksOf("review");
    const command = comment();

    const response = await sendCommand(command);

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      outcome: "ignored",
      reason: "a review task of this head is waiting for an agent",
      taskId: automatic?._id,
      reply: "posted",
    });
    expect((await tasksOf("review")).map((task) => task.key)).toEqual([automatic?.key]);
    expect(botReplies()).toEqual([
      "> /review\n\nA review of this head (`aaaaaaa`) is already waiting for an agent, so the hub starts no new review.",
    ]);
    expect(github.commentReactions(REPOSITORY, command.id)).toEqual([]);
  });

  it("replies that the open task is running, with its start and latest end, and admits no task", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-10T10:00:00.000Z") });
    await deliver(t, pullRequestEvent(OPENED));
    const [automatic] = await tasksOf("review");
    const { key: machineKey } = await machineKeyFor(t, "laptop", "reviewer");
    await t.mutation(api.board.claim, {
      machineKey,
      taskId: automatic?._id as Id<"tasks">,
      deadlineMs: 30 * 60_000,
    });
    vi.setSystemTime(new Date("2026-12-10T10:05:00.000Z"));

    const response = await sendCommand(comment());

    expect(await response.json()).toMatchObject({
      outcome: "ignored",
      reason: "a review task of this head is running",
      taskId: automatic?._id,
      reply: "posted",
    });
    expect(await tasksOf("review")).toHaveLength(1);
    expect(botReplies()).toEqual([
      "> /review\n\nA review of this head (`aaaaaaa`) is already running. It started at 2026-12-10 10:00 UTC and ends by 2026-12-10 10:30 UTC at the latest, so the hub starts no new review.",
    ]);
  });

  it("refuses an open manual review of the head as it refuses an automatic review", async () => {
    await sendCommand(comment());

    const response = await sendCommand(comment());

    expect(await response.json()).toMatchObject({
      outcome: "ignored",
      reason: "a review task of this head is waiting for an agent",
    });
    expect(await tasksOf("review")).toHaveLength(1);
  });

  it("admits at most one task for two concurrent commands", async () => {
    const responses = await Promise.all([sendCommand(comment()), sendCommand(comment())]);

    expect(responses.map((response) => response.status).sort()).toEqual([200, 202]);
    expect(await tasksOf("review")).toHaveLength(1);
    expect(botReplies()).toHaveLength(1);
  });

  it.each(["completed", "failed"] as const)(
    "admits a manual review after the open task %s",
    async (state) => {
      await deliver(t, pullRequestEvent(OPENED));
      await endTasks(state);
      const command = comment();

      const response = await sendCommand(command);

      expect(response.status).toBe(202);
      expect(await response.json()).toMatchObject({ requestId: manualKey(command.id) });
      expect(botReplies()).toEqual([]);
    },
  );

  it("keeps the refusal when GitHub refuses the reply", async () => {
    await deliver(t, pullRequestEvent(OPENED));
    github.issueCommentFault = 403;

    const response = await sendCommand(comment());

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      outcome: "ignored",
      reason: "a review task of this head is waiting for an agent",
      reply: "failed: GitHub answered 403",
    });
    expect(await tasksOf("review")).toHaveLength(1);
    expect(botReplies()).toEqual([]);
  });
});

describe("who may use a task command", () => {
  it.each([
    ["/review", "admin"],
    ["/review", "maintain"],
    ["/review", "write"],
    ["/explain", "admin"],
    ["/explain", "maintain"],
    ["/explain", "write"],
  ] as const)("admits %s from a sender with %s", async (body, role) => {
    github.grantRole(REPOSITORY, "someone", role);

    const response = await sendCommand(comment(body, "someone"));

    expect(response.status).toBe(202);
  });

  it.each([
    ["/review", "review", "triage"],
    ["/review", "review", "read"],
    ["/explain", "explain", "triage"],
    ["/explain", "explain", "read"],
  ] as const)(
    "ignores %s from a sender with %s silently, and logs the command",
    async (body, kind, role: RepositoryRole) => {
      github.grantRole(REPOSITORY, "outsider", role);
      const logged: unknown[] = [];
      vi.spyOn(console, "info").mockImplementation((line: unknown) => logged.push(line));
      const command = comment(body, "outsider");

      const response = await sendCommand(command, "comment-delivery-9");

      expect(response.status).toBe(200);
      const answer = {
        outcome: "ignored",
        reason: "sender lacks write access",
        kind,
        commentId: command.id,
        sender: "outsider",
      };
      expect(await response.json()).toMatchObject(answer);
      expect(logged.map((line) => JSON.parse(String(line)))).toContainEqual(
        expect.objectContaining({ ...answer, deliveryId: "comment-delivery-9" }),
      );
      expect(await tasksOf("review")).toEqual([]);
      expect(await tasksOf("explain")).toEqual([]);
      expect(github.commentReactions(REPOSITORY, command.id)).toEqual([]);
      expect(github.issueComments(REPOSITORY, OPENED.number)).toHaveLength(1);
    },
  );

  it.each(["/review", "/explain"])(
    "ignores %s from a sender who is not a collaborator silently",
    async (body) => {
      const command = comment(body, "stranger");

      const response = await sendCommand(command);

      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        outcome: "ignored",
        reason: "sender lacks write access",
        permission: "none",
      });
      expect(await tasksOf("review")).toEqual([]);
      expect(await tasksOf("explain")).toEqual([]);
      expect(github.commentReactions(REPOSITORY, command.id)).toEqual([]);
      expect(botReplies()).toEqual([]);
    },
  );

  it("gives a sender without write access no reply while a review task of the head is open", async () => {
    await deliver(t, pullRequestEvent(OPENED));
    github.grantRole(REPOSITORY, "reader", "read");

    const response = await sendCommand(comment("/review", "reader"));

    expect(await response.json()).toMatchObject({ reason: "sender lacks write access" });
    expect(botReplies()).toEqual([]);
  });

  it("asks GitHub only for read access to check the sender", async () => {
    await sendCommand(comment());

    expect(github.calls[0]).toMatchObject({
      method: "POST",
      path: "/app/installations/77/access_tokens",
      body: { repository_ids: [1001], permissions: { pull_requests: "read", metadata: "read" } },
    });
  });
});

describe("comments that are not a task command", () => {
  const NOT_A_TASK_COMMAND = "comment is not a task command";
  it.each([
    ["ordinary discussion", "Looks good to me", {}, NOT_A_TASK_COMMAND],
    ["a command inside a sentence", "please /review this", {}, NOT_A_TASK_COMMAND],
    ["a command with extra text", "/explain please", {}, NOT_A_TASK_COMMAND],
    ["both commands in one comment", "/review\n/explain", {}, NOT_A_TASK_COMMAND],
    ["a longer command word", "/reviewer", {}, NOT_A_TASK_COMMAND],
    ["a longer explain word", "/explainer", {}, NOT_A_TASK_COMMAND],
    ["a quoted review command", "> /review", {}, NOT_A_TASK_COMMAND],
    ["a quoted explain command", "> /explain", {}, NOT_A_TASK_COMMAND],
    ["an edited command", "/explain", { action: "edited" }, "action edited not handled"],
    ["a deleted command", "/review", { action: "deleted" }, "action deleted not handled"],
    [
      "a review command on a plain issue",
      "/review",
      { onPullRequest: false },
      "comment not on a pull request",
    ],
    [
      "an explain command on a plain issue",
      "/explain",
      { onPullRequest: false },
      "comment not on a pull request",
    ],
  ])("ignores %s before any GitHub call", async (_label, body, options, reason) => {
    const response = await deliver(
      t,
      issueCommentEvent(OPENED, { id: 7100, body, sender: MAINTAINER }, options),
      { event: "issue_comment" },
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ outcome: "ignored", reason });
    expect(github.calls).toEqual([]);
    expect(await tasksOf("review")).toEqual([]);
    expect(await tasksOf("explain")).toEqual([]);
  });

  it.each([
    ["/review", "review"],
    ["  /Review \n", "review"],
    ["/REVIEW", "review"],
    ["/explain", "explain"],
    ["\t/Explain  ", "explain"],
    ["/EXPLAIN", "explain"],
  ] as const)("takes %j as a %s command", async (body, kind) => {
    const response = await sendCommand(comment(body));

    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({ kind });
    expect(await tasksOf(kind)).toHaveLength(1);
  });

  it("rejects a malformed issue_comment payload", async () => {
    const response = await deliver(t, { action: "created" }, { event: "issue_comment" });

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      outcome: "rejected",
      reason: "malformed issue_comment payload",
    });
  });
});

describe("repository policy and failures", () => {
  it("refuses a task command on a repository that is not enabled, before calling GitHub", async () => {
    connectGitHubDouble(github, { GITHUB_ALLOWED_REPOSITORIES: "acme/other" });

    const response = await sendCommand(comment());

    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({
      outcome: "rejected",
      reason: "repository not enabled",
    });
    expect(github.calls).toEqual([]);
    expect(await tasksOf("review")).toEqual([]);
  });

  it("answers a GitHub outage as a failed delivery to retry", async () => {
    github.outage = 503;

    const response = await sendCommand(comment());

    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({
      outcome: "failed",
      reason: expect.stringMatching(/retry the delivery$/),
    });
    expect(await tasksOf("review")).toEqual([]);
  });

  it("answers a Board failure as a failed delivery to retry, and admits on redelivery", async () => {
    const command = comment();
    const board = hubBoard();

    const failed = await admitDirectly(command, {
      ...board,
      admitManualTask: () => Promise.reject(new Error("Board did not answer")),
    });
    const redelivered = await admitDirectly(command, board);

    expect(failed).toMatchObject({
      status: 503,
      outcome: "failed",
      details: { reason: "Board did not confirm the manual task; retry the delivery" },
    });
    expect(redelivered).toMatchObject({ status: 202, outcome: "admitted" });
    expect(await tasksOf("review")).toHaveLength(1);
  });
});

function hubBoard(): AdmissionBoard {
  return {
    admit: (kind, request) => t.mutation(internal.admission.admitTask, { kind, request }),
    admitManualTask: (kind, request) =>
      t.mutation(internal.admission.admitManualTask, { kind, request }),
    otherVersions: (kind, of) => t.query(internal.admission.otherVersionTasks, { kind, ...of }),
    supersede: (kind, tasks, version) =>
      t.mutation(internal.admission.supersedeTasks, { kind, tasks, version }),
  };
}

function admitDirectly(command: { id: number; sender: string }, board: AdmissionBoard) {
  const deadline = AbortSignal.timeout(8_000);
  return admitTaskCommand(
    {
      number: OPENED.number,
      repository: { id: 1001, fullName: REPOSITORY, url: `https://github.com/${REPOSITORY}` },
      installationId: 77,
      webhook: {
        event: "issue_comment",
        action: "created",
        deliveryId: "comment-delivery-2",
        installationId: 77,
        receivedAt: "2026-12-10T10:00:00.000Z",
      },
      kind: "review",
      command: { commentId: command.id, sender: command.sender },
    },
    {
      config: gitHubConfig(process.env),
      github: new GitHubApp({
        apiUrl: github.url,
        appJwt: appJwtSigner(github.appId, github.privateKey),
        signal: deadline,
        fetch: github.fetch,
      }),
      board,
      deadline,
    },
  );
}
