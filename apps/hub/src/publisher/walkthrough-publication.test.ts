import type { WalkthroughReport } from "@access-guild/contracts/walkthrough-report";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { storedTask, taskEvents } from "../../testing/board.ts";
import { APP_SLUG, type GitHubDouble, gitHubDouble } from "../../testing/github-double.ts";
import { connectGitHubDouble, disconnectGitHubDouble } from "../../testing/github-environment.ts";
import { type HubTest, hubTest } from "../../testing/hub.ts";
import {
  addReviewedPullRequest,
  type CompletedOptions,
  captureLogs,
  changeTask,
  completedTask,
  deliveryRows,
  HEAD,
  NEW_HEAD,
  PR,
  REPOSITORY,
  runDue,
} from "../../testing/publications.ts";
import { type ReportBound, walkthroughReport } from "../../testing/reports.ts";

const NOW = Date.UTC(2026, 11, 6, 12);
const MARKER = "<!-- access-guild:pr-walkthrough repository=acme/web pr=12 -->";

let github: GitHubDouble;
let t: HubTest;

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
  captureLogs();
  github = gitHubDouble();
  connectGitHubDouble(github);
  addReviewedPullRequest(github);
  t = hubTest();
});

afterEach(() => {
  disconnectGitHubDouble();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const commentsOnPr = () => github.issueComments(REPOSITORY, PR);

const explained =
  (walkthrough: Partial<WalkthroughReport["walkthrough"]>, ci = true) =>
  (bound: ReportBound): WalkthroughReport => {
    const report = walkthroughReport(bound);
    return {
      ...report,
      walkthrough: { ...report.walkthrough, ...walkthrough },
      externalEvidence: ci
        ? [{ kind: "ci", source: "GitHub check runs for the head commit", summary: "2 passed" }]
        : [],
    };
  };

async function published(options: CompletedOptions = {}) {
  const completed = await completedTask(t, "explain", options);
  await runDue(t);
  return { ...completed, task: await storedTask(t, completed.taskId) };
}

describe("publishing a completed explain task", () => {
  it("makes the App's walkthrough comment on the PR and records it as delivered", async () => {
    const { taskId, task } = await published({
      report: explained({
        works:
          "```mermaid\nflowchart LR\n  Refund --> Provider\n```\nThe refund calls the provider.",
      }),
    });

    const comments = commentsOnPr();
    expect(comments).toHaveLength(1);
    const [comment] = comments;
    expect(comment?.login).toBe(`${APP_SLUG}[bot]`);
    expect(comment?.body).toContain(MARKER);
    expect(comment?.body).toContain("### 🧭 What this PR does");
    expect(comment?.body).toContain(`the diff at \`${HEAD.slice(0, 7)}\``);
    expect(comment?.body).toContain("#### What changed and why\n\nAdds a refund path to payments.");
    expect(comment?.body).toContain("```mermaid\nflowchart LR\n  Refund --> Provider\n```");
    expect(comment?.body).toContain(
      "#### Evidence\n\n- CI (not run by the agents), GitHub check runs for the head commit: 2 passed",
    );
    expect(comment?.body).toContain("#### Risks and follow-up\n\nZero refunds are not validated.");
    expect(task.publication).toEqual({
      status: "published",
      deliveryAttempts: 1,
      delivered: {
        walkthrough: {
          commentId: expect.any(Number),
          url: expect.stringMatching(/^https:\/\/github\.com\/acme\/web\/pull\/12#issuecomment-/),
          updated: false,
        },
      },
    });
    expect(await deliveryRows(t, taskId)).toEqual([
      { epoch: 1, attempt: 1, status: "published", ended: true },
    ]);
    expect((await taskEvents(t, taskId)).at(-1)).toMatchObject({
      type: "published",
      data: { deliveryAttempt: 1, walkthrough: { updated: false } },
    });
    expect(github.reviews(REPOSITORY, PR)).toEqual([]);
    expect(github.reactions(REPOSITORY, PR)).toEqual([]);
  });

  it("says when no CI results were available", async () => {
    await published({ report: explained({}, false) });

    expect(commentsOnPr()[0]?.body).toContain(
      "#### Evidence\n\n- No CI results were available for this head.",
    );
  });

  it("neither mentions anyone nor renders HTML the model wrote", async () => {
    await published({ report: explained({ works: "Ask @octocat <img src=x>." }) });

    const body = commentsOnPr()[0]?.body ?? "";
    expect(body).not.toMatch(/(^|[^\w])@octocat/);
    expect(body).toContain("@​octocat");
    expect(body).toContain("&lt;img src=x>");
  });

  it("updates the PR's one walkthrough comment for a new head", async () => {
    await published();
    github.updatePullRequest(REPOSITORY, PR, { headSha: NEW_HEAD });

    const { task } = await published({
      head: NEW_HEAD,
      report: explained({ changed: "Second head." }),
    });

    expect(task.publication?.delivered).toMatchObject({ walkthrough: { updated: true } });
    const comments = commentsOnPr();
    expect(comments).toHaveLength(1);
    expect(comments[0]?.edits).toBe(1);
    expect(comments[0]?.body).toContain("Second head.");
    expect(comments[0]?.body).toContain(`\`${NEW_HEAD.slice(0, 7)}\``);
  });

  it("does not take a person's comment quoting the walkthrough marker as the walkthrough", async () => {
    github.addIssueComment(REPOSITORY, PR, { login: "mallory", body: MARKER });

    await published();

    const comments = commentsOnPr();
    expect(comments).toHaveLength(2);
    expect(comments[0]?.edits).toBe(0);
  });

  it("withholds a walkthrough of a superseded task", async () => {
    const { taskId } = await completedTask(t, "explain");
    await changeTask(t, taskId, { supersededBy: { version: NEW_HEAD } });

    await runDue(t);

    expect(commentsOnPr()).toEqual([]);
    expect((await storedTask(t, taskId)).publication).toEqual({
      status: "withheld",
      deliveryAttempts: 1,
      cause: "stale",
      reason: `the task was superseded by head ${NEW_HEAD}`,
    });
  });

  it("withholds a walkthrough whose head is no longer the PR's head", async () => {
    github.updatePullRequest(REPOSITORY, PR, { headSha: NEW_HEAD });

    const { task } = await published();

    expect(commentsOnPr()).toEqual([]);
    expect(task.publication).toMatchObject({
      status: "withheld",
      cause: "stale",
      reason: `the PR head moved to ${NEW_HEAD}; the walkthrough covers ${HEAD}`,
    });
  });
});
