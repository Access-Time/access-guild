import type { TaskKind } from "@access-guild/contracts/agent-roles";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Doc } from "../../convex/_generated/dataModel.js";
import { deliver, issueCommentEvent, pullRequestEvent } from "../../testing/deliveries.ts";
import {
  APP_SLUG,
  type GitHubDouble,
  gitHubDouble,
  type PullRequestFixture,
  type RepositoryRole,
} from "../../testing/github-double.ts";
import { connectGitHubDouble, disconnectGitHubDouble } from "../../testing/github-environment.ts";
import { type HubTest, hubTest } from "../../testing/hub.ts";

const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);
const NEXT = "c".repeat(40);
const REPOSITORY = "acme/web";
const NOTICE_MARKER = "<!-- access-guild:write-access-notice repository=acme/web pr=12 -->";
const MAINTAINER = "maintainer";
const OUTSIDER = "outside-contributor";
const OUTSIDE_PR: PullRequestFixture = {
  owner: "acme",
  repo: "web",
  repositoryId: 1001,
  number: 12,
  headSha: HEAD,
  baseSha: BASE,
  author: { login: OUTSIDER, role: "read" },
};

let github: GitHubDouble;
let t: HubTest;

beforeEach(() => {
  github = gitHubDouble();
  github.install(77, [OUTSIDE_PR.repositoryId], { metadata: "read", pull_requests: "write" });
  github.addPullRequest(OUTSIDE_PR);
  github.grantRole(REPOSITORY, MAINTAINER, "write");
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

describe("the author gate", () => {
  it("admits no task for a PR whose author has no write access", async () => {
    const response = await deliver(t, pullRequestEvent(OUTSIDE_PR));

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      outcome: "ignored",
      reason: "author has no write access",
      author: OUTSIDER,
      permission: "read",
      superseded: [],
    });
    expect(await tasksOf("review")).toEqual([]);
    expect(await tasksOf("explain")).toEqual([]);
  });

  it.each<RepositoryRole>(["admin", "write", "maintain"])(
    "admits both tasks when the author's role is %s",
    async (role) => {
      github.addPullRequest({ ...OUTSIDE_PR, author: { login: "member", role } });

      const response = await deliver(t, pullRequestEvent(OUTSIDE_PR));

      expect(response.status).toBe(202);
      expect(await response.json()).toMatchObject({ outcome: "admitted" });
      expect(await tasksOf("review")).toHaveLength(1);
      expect(await tasksOf("explain")).toHaveLength(1);
    },
  );

  it.each<[string, RepositoryRole | undefined, string]>([
    ["triage", "triage", "read"],
    ["read", "read", "read"],
    ["no role", undefined, "none"],
  ])("admits nothing when the author has %s", async (_, role, permission) => {
    github.addPullRequest({
      ...OUTSIDE_PR,
      author: role === undefined ? { login: "stranger" } : { login: "stranger", role },
    });

    const response = await deliver(t, pullRequestEvent(OUTSIDE_PR));

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      outcome: "ignored",
      reason: "author has no write access",
      author: "stranger",
      permission,
    });
    expect(await tasksOf("review")).toEqual([]);
    expect(await tasksOf("explain")).toEqual([]);
  });

  it("admits nothing for a bot the permission API does not know", async () => {
    github.addPullRequest({ ...OUTSIDE_PR, author: { login: "dependabot[bot]" } });

    const response = await deliver(t, pullRequestEvent(OUTSIDE_PR));

    expect(await response.json()).toMatchObject({
      outcome: "ignored",
      reason: "author has no write access",
      author: "dependabot[bot]",
      permission: "none",
    });
    expect(await tasksOf("review")).toEqual([]);
  });
});

async function reviewCommand(): Promise<Doc<"tasks">> {
  const body = "/review";
  const id = github.addIssueComment(REPOSITORY, OUTSIDE_PR.number, { body, login: MAINTAINER });
  const response = await deliver(
    t,
    issueCommentEvent(OUTSIDE_PR, { id, body, sender: MAINTAINER }),
    { event: "issue_comment" },
  );
  expect(response.status).toBe(202);
  const [manual] = await tasksOf("review");
  if (manual === undefined) throw new Error("the /review command admitted no task");
  return manual;
}

function pushHead(headSha: string) {
  github.updatePullRequest(REPOSITORY, OUTSIDE_PR.number, { headSha });
}

describe("the author gate on each admitting action", () => {
  it.each(["opened", "synchronize", "reopened", "ready_for_review"])(
    "admits nothing when an outside PR is %s",
    async (action) => {
      const response = await deliver(t, pullRequestEvent(OUTSIDE_PR, { action }));

      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        outcome: "ignored",
        reason: "author has no write access",
        author: OUTSIDER,
      });
      expect(await tasksOf("review")).toEqual([]);
      expect(await tasksOf("explain")).toEqual([]);
    },
  );

  it("supersedes the tasks of the older head on a push and admits nothing", async () => {
    github.grantRole(REPOSITORY, OUTSIDER, "write");
    await deliver(t, pullRequestEvent(OUTSIDE_PR));
    const [review] = await tasksOf("review");
    const [explain] = await tasksOf("explain");
    github.grantRole(REPOSITORY, OUTSIDER, "read");
    pushHead(NEXT);

    const response = await deliver(t, pullRequestEvent(OUTSIDE_PR, { action: "synchronize" }));

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      outcome: "ignored",
      reason: "author has no write access",
      superseded: expect.arrayContaining([review?._id, explain?._id]),
    });
    expect((await tasksOf("review")).map((task) => [task.version, task.state])).toEqual([
      [HEAD, "canceled"],
    ]);
    expect((await tasksOf("explain")).map((task) => [task.version, task.state])).toEqual([
      [HEAD, "canceled"],
    ]);
  });

  it("admits nothing for a push after a manual task", async () => {
    const manual = await reviewCommand();
    pushHead(NEXT);

    const response = await deliver(t, pullRequestEvent(OUTSIDE_PR, { action: "synchronize" }));

    expect(await response.json()).toMatchObject({
      outcome: "ignored",
      reason: "author has no write access",
      superseded: [manual._id],
    });
    expect((await tasksOf("review")).map((task) => [task.version, task.state])).toEqual([
      [HEAD, "canceled"],
    ]);
    expect(await tasksOf("explain")).toEqual([]);
  });

  it("does not retry a failed manual task when an outside PR is reopened", async () => {
    const manual = await reviewCommand();
    await t.run((ctx) =>
      ctx.db.patch(manual._id, { state: "failed", failure: { reason: "attempts exhausted" } }),
    );

    const response = await deliver(t, pullRequestEvent(OUTSIDE_PR, { action: "reopened" }));

    expect(await response.json()).toMatchObject({
      outcome: "ignored",
      reason: "author has no write access",
      superseded: [],
    });
    expect((await tasksOf("review")).map((task) => task.state)).toEqual(["failed"]);
    expect(await tasksOf("explain")).toEqual([]);
  });

  it("gates a push by a maintainer, because the author decides", async () => {
    const event = pullRequestEvent(OUTSIDE_PR, { action: "synchronize" });
    github.grantRole(REPOSITORY, "octocat", "admin");
    expect(event).toMatchObject({ sender: { login: "octocat" } });
    pushHead(NEXT);

    const response = await deliver(t, event);

    expect(await response.json()).toMatchObject({
      outcome: "ignored",
      reason: "author has no write access",
      author: OUTSIDER,
    });
    expect(await tasksOf("review")).toEqual([]);
  });

  it("asks GitHub again later when the permission check fails", async () => {
    github.fault = (call) => (call.path.endsWith("/permission") ? 503 : null);

    const response = await deliver(t, pullRequestEvent(OUTSIDE_PR));

    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({
      outcome: "failed",
      reason: "GitHub unavailable (GitHub answered 503); retry the delivery",
    });
    expect(await tasksOf("review")).toEqual([]);
    expect(github.issueComments(REPOSITORY, OUTSIDE_PR.number)).toEqual([]);
  });
});

describe("the notice comment", () => {
  const notices = () =>
    github
      .issueComments(REPOSITORY, OUTSIDE_PR.number)
      .filter((comment) => comment.body.includes(NOTICE_MARKER));

  it("tells people with write access how to start the agents", async () => {
    const response = await deliver(t, pullRequestEvent(OUTSIDE_PR));

    expect(await response.json()).toMatchObject({ notice: "posted" });
    const [notice] = notices();
    expect(notices()).toHaveLength(1);
    expect(notice?.login).toBe(`${APP_SLUG}[bot]`);
    expect(notice?.body).toContain("starts no review or walkthrough automatically");
    expect(notice?.body).toContain("`/review`");
    expect(notice?.body).toContain("`/explain`");
  });

  it("posts one notice over several events and redeliveries", async () => {
    await deliver(t, pullRequestEvent(OUTSIDE_PR), { deliveryId: "delivery-1" });
    github.addPullRequest({ ...OUTSIDE_PR, headSha: NEXT });
    await deliver(t, pullRequestEvent(OUTSIDE_PR, { action: "synchronize" }));
    const redelivered = await deliver(t, pullRequestEvent(OUTSIDE_PR), {
      deliveryId: "delivery-1",
    });

    expect(await redelivered.json()).toMatchObject({
      outcome: "ignored",
      reason: "author has no write access",
      notice: "exists",
    });
    expect(notices()).toHaveLength(1);
  });

  it("posts no notice on a draft until it is ready for review", async () => {
    github.addPullRequest({ ...OUTSIDE_PR, draft: true });

    const opened = await deliver(t, pullRequestEvent({ ...OUTSIDE_PR, draft: true }));

    expect(await opened.json()).toMatchObject({
      outcome: "ignored",
      reason: "author has no write access",
    });
    expect(notices()).toEqual([]);

    github.addPullRequest(OUTSIDE_PR);
    const ready = await deliver(t, pullRequestEvent(OUTSIDE_PR, { action: "ready_for_review" }));

    expect(await ready.json()).toMatchObject({ notice: "posted" });
    expect(notices()).toHaveLength(1);
    expect(await tasksOf("review")).toEqual([]);
  });

  it("still answers the delivery when the notice cannot be posted", async () => {
    github.issueCommentFault = 403;

    const response = await deliver(t, pullRequestEvent(OUTSIDE_PR));

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      outcome: "ignored",
      reason: "author has no write access",
      notice: "failed: GitHub answered 403",
    });
    expect(notices()).toEqual([]);
  });

  it("leaves a comment that only quotes the marker to its author", async () => {
    github.addIssueComment(REPOSITORY, OUTSIDE_PR.number, {
      body: `Copied: ${NOTICE_MARKER}`,
      login: OUTSIDER,
    });

    const response = await deliver(t, pullRequestEvent(OUTSIDE_PR));

    expect(await response.json()).toMatchObject({ notice: "posted" });
    expect(notices().filter((comment) => comment.login === `${APP_SLUG}[bot]`)).toHaveLength(1);
  });
});
