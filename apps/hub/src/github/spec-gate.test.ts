import type { TaskKind } from "@access-guild/contracts/agent-roles";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Doc } from "../../convex/_generated/dataModel.js";
import { deliver, pullRequestEvent } from "../../testing/deliveries.ts";
import {
  APP_SLUG,
  type GitHubDouble,
  gitHubDouble,
  type PullRequestFixture,
} from "../../testing/github-double.ts";
import { connectGitHubDouble, disconnectGitHubDouble } from "../../testing/github-environment.ts";
import { type HubTest, hubTest } from "../../testing/hub.ts";

const HEAD = "a".repeat(40);
const NEXT = "c".repeat(40);
const REPOSITORY = "acme/web";
const NOTICE_MARKER = "<!-- access-guild:spec-notice repository=acme/web pr=12 -->";
const NO_SPEC: PullRequestFixture = {
  owner: "acme",
  repo: "web",
  repositoryId: 1001,
  number: 12,
  headSha: HEAD,
  baseSha: "b".repeat(40),
  body: "Fix a typo in the footer.",
};

let github: GitHubDouble;
let t: HubTest;

beforeEach(() => {
  github = gitHubDouble();
  github.install(77, [NO_SPEC.repositoryId], { metadata: "read", pull_requests: "write" });
  github.addPullRequest(NO_SPEC);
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

const notices = () =>
  github
    .issueComments(REPOSITORY, NO_SPEC.number)
    .filter((comment) => comment.body.includes(NOTICE_MARKER));

function push(change: Partial<PullRequestFixture>) {
  github.updatePullRequest(REPOSITORY, NO_SPEC.number, change);
  return deliver(t, pullRequestEvent({ ...NO_SPEC, ...change }, { action: "synchronize" }));
}

describe("an automatic admission without a spec", () => {
  it("admits only the explain task, posts the spec notice and records no spec", async () => {
    const response = await deliver(t, pullRequestEvent(NO_SPEC));

    expect(response.status).toBe(202);
    const [explain] = await tasksOf("explain");
    expect(await response.json()).toMatchObject({
      outcome: "admitted",
      explainTaskId: explain?._id,
      reviewNotAdmitted: { reason: "no spec", notice: "posted" },
    });
    expect(await tasksOf("review")).toEqual([]);
    const [notice] = notices();
    expect(notices()).toHaveLength(1);
    expect(notice?.login).toBe(`${APP_SLUG}[bot]`);
    expect(notice?.body).toContain("no `## Spec` section");
    expect(notice?.body).toContain("the automatic review did not run");
    expect(notice?.body).toContain("`/review`");
  });

  it("posts no second notice for a later head without a spec", async () => {
    await deliver(t, pullRequestEvent(NO_SPEC));

    const response = await push({ headSha: NEXT });

    expect(await response.json()).toMatchObject({
      outcome: "admitted",
      reviewNotAdmitted: { reason: "no spec", notice: "exists" },
    });
    expect(notices()).toHaveLength(1);
    expect(await tasksOf("review")).toEqual([]);
    expect((await tasksOf("explain")).map((task) => [task.version, task.state])).toEqual([
      [HEAD, "canceled"],
      [NEXT, "ready"],
    ]);
  });

  it("admits a review task for a push that adds the spec", async () => {
    await deliver(t, pullRequestEvent(NO_SPEC));

    const response = await push({
      headSha: NEXT,
      body: "Fix a typo in the footer.\n\n## Spec\n\nThe footer says Copyright.",
    });

    const [review] = await tasksOf("review");
    expect(await response.json()).toMatchObject({ outcome: "admitted", taskId: review?._id });
    expect(review).toMatchObject({ version: NEXT, state: "ready" });
    expect(review?.request.subject).toMatchObject({ spec: "The footer says Copyright." });
    expect(notices()).toHaveLength(1);
  });

  it("posts no notice for a draft PR", async () => {
    github.addPullRequest({ ...NO_SPEC, draft: true });

    const response = await deliver(t, pullRequestEvent({ ...NO_SPEC, draft: true }));

    expect(await response.json()).toMatchObject({
      outcome: "ignored",
      reason: "draft deferred until ready",
    });
    expect(notices()).toEqual([]);
  });

  it("still admits the explain task when the notice cannot be posted", async () => {
    github.issueCommentFault = 403;

    const response = await deliver(t, pullRequestEvent(NO_SPEC));

    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({
      outcome: "admitted",
      reviewNotAdmitted: { reason: "no spec", notice: "failed: GitHub answered 403" },
    });
    expect(await tasksOf("explain")).toHaveLength(1);
    expect(notices()).toEqual([]);
  });
});
