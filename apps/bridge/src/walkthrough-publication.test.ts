import { type Board, board, type Watcher } from "@vercel/board";
import { local } from "@vercel/board/backend-local";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { APP_SLUG, type GitHubDouble, startGitHubDouble } from "../testing/github-double.ts";
import {
  addReviewedPullRequest,
  BASE,
  bridgeConfig,
  CHANNEL,
  type Completion,
  completedExplain as completed,
  completedReview,
  EXPLAIN_REQUEST_ID,
  EXPLAINER_ACTOR,
  failingReport,
  HEAD,
  NEW_HEAD,
  reviewRequest,
  WEB,
  walkthroughReport,
} from "../testing/review-results.ts";
import type { BridgeConfig } from "./admission.ts";
import { type PublicationRecord, publicationRecords } from "./publication-record.ts";
import { PUBLISHER_PROFILE, publicationWatcher } from "./publication-watcher.ts";
import { walkthroughPublication } from "./walkthrough-publication.ts";

let github: GitHubDouble;
let team: Board;
let bridge: Board;
let reviewer: Board;
let explainer: Board;
let logs: Record<string, unknown>[];
let settings: Partial<BridgeConfig>;
let publisher: Board | undefined;
let current: symbol;

beforeEach(async () => {
  logs = [];
  settings = {};
  github = await startGitHubDouble();
  addReviewedPullRequest(github);
  publisher = undefined;
  const watcher = publicationWatcher(options());
  const generation = Symbol("test");
  current = generation;
  const observed: Watcher = {
    tail: watcher.tail,
    run: async (context) => {
      if (current !== generation) return;
      publisher ??= context.board;
      await watcher.run(context);
    },
  };
  team = board({ backend: local({ memory: true }), watch: { [PUBLISHER_PROFILE]: observed } });
  bridge = team.as("bridge");
  reviewer = team.as("reviewer");
  explainer = team.as("explainer");
});

afterEach(async () => {
  current = Symbol("finished");
  await github.close();
});

function options() {
  return {
    channel: CHANNEL,
    config: (): BridgeConfig => bridgeConfig(github, settings),
    producerActor: async () => (await bridge.me()).actor,
    log: (entry: Record<string, unknown>) => logs.push(entry),
  };
}

function completedExplain(change: Partial<Completion> = {}): Promise<string> {
  return completed({ producer: bridge, as: explainer, ...change });
}

async function settled(taskId: string, timeoutMs = 5_000): Promise<PublicationRecord[]> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const { replies } = await bridge.thread(taskId, { limit: 100 });
    const records = publicationRecords(replies);
    if (records.some((record) => record.status !== "pending")) return records;
    if (Date.now() > deadline) return records;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

const commentsOnPr = () => github.issueComments(WEB.fullName, 12);
const final = (records: PublicationRecord[]) =>
  records.find((record) => record.status !== "pending");

describe("publishing an accepted walkthrough to GitHub", () => {
  it("posts the explainer's walkthrough as the PR's one comment and records its publication on Board", async () => {
    const taskId = await completedExplain();
    const records = await settled(taskId);

    const comments = commentsOnPr();
    expect(comments).toHaveLength(1);
    const [comment] = comments;
    expect(comment?.login).toBe(`${APP_SLUG}[bot]`);
    expect(comment?.body).toContain(
      "<!-- access-guild:pr-walkthrough repository=acme/web pr=12 -->",
    );
    expect(comment?.body).toContain("### 🧭 What this PR does");
    expect(comment?.body).toContain(`the diff at \`${HEAD.slice(0, 7)}\``);
    expect(comment?.body).toContain("#### What changed and why\n\nAdds a refund path to payments.");
    expect(comment?.body).toContain("```mermaid\nflowchart LR\n  Refund --> Provider\n```");
    expect(comment?.body).toContain(
      "#### Evidence\n\n- CI (not run by the agents), GitHub check runs for the head commit: 2 passed",
    );
    expect(comment?.body).toContain("#### Risks and follow-up\n\nZero refunds are not validated.");
    expect(final(records)).toMatchObject({
      status: "published",
      taskId,
      attemptId: `explain-${taskId}-e1-a1`,
      requestId: EXPLAIN_REQUEST_ID,
      reviewedHead: HEAD,
      walkthrough: { updated: false },
    });
    const { message, replies } = await bridge.thread(taskId, { limit: 100 });
    expect(message.labels.publication).toBe("published");
    expect(message.task?.state).toBe("completed");
    expect(replies.at(-1)?.by.actor).toBe((await publisher?.me())?.actor);
    expect(github.reviews(WEB.fullName, 12)).toEqual([]);
    expect(github.reactions(WEB.fullName, 12)).toEqual([]);
  });

  it("neither mentions anyone nor renders HTML the model wrote", async () => {
    await settled(await completedExplain());

    const body = commentsOnPr()[0]?.body ?? "";
    expect(body).not.toMatch(/(^|[^\w])@octocat/);
    expect(body).toContain("@​octocat");
    expect(body).toContain("&lt;img src=x>");
  });

  it("keeps one walkthrough comment per PR, updated for each new head", async () => {
    await settled(await completedExplain());
    github.addPullRequest({
      owner: "acme",
      repo: "web",
      repositoryId: WEB.id,
      number: 12,
      headSha: NEW_HEAD,
      baseSha: BASE,
    });
    const request = reviewRequest();
    const next = {
      ...request,
      requestId: `github:${WEB.id}:pr:12:head:${NEW_HEAD}:automatic:explain`,
      pullRequest: { ...request.pullRequest, head: { ...request.pullRequest.head, sha: NEW_HEAD } },
    };
    const second = await completedExplain({
      request: next,
      report: (id) => {
        const report = walkthroughReport(id);
        return {
          ...report,
          binding: {
            ...report.binding,
            requestId: next.requestId,
            pullRequest: { ...report.binding.pullRequest, headSha: NEW_HEAD },
          },
          walkthrough: { ...report.walkthrough, changed: "Second head." },
        };
      },
    });

    expect(final(await settled(second))).toMatchObject({
      status: "published",
      reviewedHead: NEW_HEAD,
      walkthrough: { updated: true },
    });
    const comments = commentsOnPr();
    expect(comments).toHaveLength(1);
    expect(comments[0]?.edits).toBe(1);
    expect(comments[0]?.body).toContain("Second head.");
    expect(comments[0]?.body).toContain(`\`${NEW_HEAD.slice(0, 7)}\``);
  });

  it("does not take a person's comment quoting the walkthrough marker as the walkthrough", async () => {
    github.addIssueComment(WEB.fullName, 12, {
      login: "mallory",
      body: "<!-- access-guild:pr-walkthrough repository=acme/web pr=12 -->",
    });
    await settled(await completedExplain());

    const comments = commentsOnPr();
    expect(comments).toHaveLength(2);
    expect(comments[0]?.edits).toBe(0);
  });

  it("posts no second comment when the same completion is handled again", async () => {
    const taskId = await completedExplain();
    await settled(taskId);
    const { message } = await bridge.thread(taskId, { limit: 1 });
    if (!publisher) throw new Error("the publication watcher never ran");

    const again = await walkthroughPublication.publish(
      {
        taskId,
        epoch: message.task?.epoch ?? 0,
        result: message.task?.result ?? null,
        completedBy: EXPLAINER_ACTOR,
      },
      { ...options(), board: publisher },
    );

    expect(again).toBe("already-published");
    expect(commentsOnPr()).toHaveLength(1);
    expect(commentsOnPr()[0]?.edits).toBe(0);
  });

  it("keeps the walkthrough pending through a GitHub outage, then publishes it when Board runs the watcher again", async () => {
    let refused = 0;
    github.fault = (call) =>
      call.method === "POST" && call.path.endsWith("/issues/12/comments") && refused++ === 0
        ? 502
        : null;
    const taskId = await completedExplain();

    const records = await settled(taskId, 10_000);

    expect(records.map((record) => [record.status, record.cause])).toEqual([
      ["pending", "unavailable"],
      ["published", undefined],
    ]);
    expect(commentsOnPr()).toHaveLength(1);
  }, 15_000);
});

describe("authority to publish a walkthrough", () => {
  it("withholds an explain task completed by anyone but the authorized explainer", async () => {
    const records = await settled(await completed({ producer: bridge, as: reviewer }));

    expect(final(records)).toMatchObject({ status: "withheld", cause: "authority" });
    expect(final(records)?.reason).toContain("not the authorized explainer");
    expect(commentsOnPr()).toEqual([]);
  });

  it("withholds a report whose bytes do not match the recorded digest", async () => {
    const records = await settled(
      await completedExplain({
        result: (result) => ({
          ...result,
          report: { ...(result.report as object), sha256: "0".repeat(64) },
        }),
      }),
    );

    expect(final(records)).toMatchObject({
      status: "withheld",
      cause: "report",
      reason: "the report attachment does not match its recorded digest",
    });
    expect(commentsOnPr()).toEqual([]);
  });

  it("withholds a report bound to the review task's request instead of the explain task's", async () => {
    const records = await settled(
      await completedExplain({
        report: (id) => {
          const report = walkthroughReport(id);
          return {
            ...report,
            binding: { ...report.binding, requestId: reviewRequest().requestId },
          };
        },
      }),
    );

    expect(final(records)).toMatchObject({ status: "withheld", cause: "authority" });
    expect(commentsOnPr()).toEqual([]);
  });

  it("records failed delivery when the explainer identity is not configured", async () => {
    settings = { explainerActor: undefined };
    const records = await settled(await completedExplain());

    expect(final(records)).toMatchObject({
      status: "failed",
      cause: "config",
      reason: "bridge misconfigured: BOARD_EXPLAINER_ACTOR is not set",
    });
    expect(commentsOnPr()).toEqual([]);
  });
});

describe("current PR snapshot for a walkthrough", () => {
  it("withholds a walkthrough whose head is no longer the PR's head", async () => {
    github.addPullRequest({
      owner: "acme",
      repo: "web",
      repositoryId: WEB.id,
      number: 12,
      headSha: NEW_HEAD,
      baseSha: BASE,
    });
    const records = await settled(await completedExplain());

    expect(final(records)).toMatchObject({
      status: "withheld",
      cause: "stale",
      reason: `the PR head moved to ${NEW_HEAD}; the walkthrough covers ${HEAD}`,
    });
    expect(commentsOnPr()).toEqual([]);
  });

  it("withholds a completed explain task the bridge superseded", async () => {
    const records = await settled(
      await completedExplain({ labels: { "superseded-by": NEW_HEAD } }),
    );

    expect(final(records)).toMatchObject({ status: "withheld", cause: "stale" });
    expect(commentsOnPr()).toEqual([]);
  });
});

describe("one watcher for both task kinds", () => {
  it("gives an explain task no review and no reactions, and a review task no walkthrough", async () => {
    const claimed = await bridge.tasks.create(CHANNEL, {
      text: "explain task",
      labels: { kind: "explain", repository: WEB.fullName, pr: "12", head: HEAD },
      noSync: true,
    });
    await explainer.tasks.claim(claimed.task.id, { lease: 300 });
    await settled(await completedExplain());
    const review = await completedReview({
      producer: bridge,
      as: reviewer,
      report: (id) => ({ ...failingReport(id), walkthrough: walkthroughReport(id).walkthrough }),
    });
    await settled(review);

    expect(github.reviews(WEB.fullName, 12)).toHaveLength(1);
    expect(commentsOnPr().map((comment) => comment.edits)).toEqual([0]);
    expect(
      logs.filter((entry) => entry.event === "review-reaction" && entry.taskId === claimed.task.id),
    ).toEqual([]);
  });
});
