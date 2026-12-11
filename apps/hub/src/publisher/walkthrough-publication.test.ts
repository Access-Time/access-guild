import type { WalkthroughReport } from "@access-guild/contracts/walkthrough-report";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { storedTask, taskEvents } from "../../testing/board.ts";
import { deliver, issueCommentEvent } from "../../testing/deliveries.ts";
import { APP_SLUG, type GitHubDouble, gitHubDouble } from "../../testing/github-double.ts";
import { connectGitHubDouble, disconnectGitHubDouble } from "../../testing/github-environment.ts";
import { type HubTest, hubTest } from "../../testing/hub.ts";
import {
  addReviewedPullRequest,
  BASE,
  type CompletedOptions,
  captureLogs,
  changeTask,
  completedTask,
  deliveryRows,
  HEAD,
  INSTALLATION,
  NEW_HEAD,
  PR,
  REPOSITORY,
  REPOSITORY_ID,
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
  it("makes the App's walkthrough comment on the PR from the agent's Markdown, as it is, and records it as delivered", async () => {
    const body = [
      "## Summary",
      "",
      "```mermaid",
      "flowchart LR",
      "  Refund --> Provider",
      "```",
      "",
      "## Merge Danger",
      "",
      "**Door:** two-way",
      "",
      "**Blast Radius:** payments",
    ].join("\n");
    const { taskId, task } = await published({ report: explained({ body }) });

    const comments = commentsOnPr();
    expect(comments).toHaveLength(1);
    const [comment] = comments;
    expect(comment?.login).toBe(`${APP_SLUG}[bot]`);
    expect(comment?.body).toContain(MARKER);
    expect(comment?.body).toContain(`the diff at \`${HEAD.slice(0, 7)}\``);
    expect(comment?.body).toContain(
      `${body}\n\n## Evidence\n\n- CI (not run by the agents), GitHub check runs for the head commit: 2 passed`,
    );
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

  it("never takes a /review reply for the walkthrough comment", async () => {
    addReviewedPullRequest(github, { state: "closed" });
    github.grantRole(REPOSITORY, "maintainer", "write");
    const command = {
      id: github.addIssueComment(REPOSITORY, PR, { body: "/review", login: "maintainer" }),
      body: "/review",
      sender: "maintainer",
    };
    const pr = {
      owner: "acme",
      repo: "web",
      repositoryId: REPOSITORY_ID,
      number: PR,
      headSha: HEAD,
      baseSha: BASE,
    };
    await deliver(t, issueCommentEvent(pr, command, { installationId: INSTALLATION }), {
      event: "issue_comment",
    });
    const [, reply] = commentsOnPr();
    addReviewedPullRequest(github);

    await published();

    const comments = commentsOnPr();
    expect(comments).toHaveLength(3);
    expect(comments[1]).toEqual(reply);
    expect(comments[2]?.body).toContain(MARKER);
  });

  it("says when no CI results were available", async () => {
    await published({ report: explained({}, false) });

    expect(commentsOnPr()[0]?.body).toContain(
      "## Evidence\n\n- No CI results were available for this head.",
    );
  });

  it("neither mentions anyone nor renders HTML the model wrote", async () => {
    await published({ report: explained({ body: "Ask @octocat <img src=x>." }) });

    const body = commentsOnPr()[0]?.body ?? "";
    expect(body).not.toMatch(/(^|[^\w])@octocat/);
    expect(body).toContain("@​octocat");
    expect(body).toContain("&lt;img src=x>");
  });

  it("cuts a body that escaping grows past GitHub's comment limit, and keeps the evidence", async () => {
    const body = "a <b> <c> <d> <e>\n".repeat(2_700).trim();

    await published({ report: explained({ body }) });

    const comment = commentsOnPr()[0]?.body ?? "";
    expect(comment.length).toBeLessThanOrEqual(65_536);
    expect(comment.length).toBeGreaterThan(64_000);
    expect(comment).toContain(
      "a &lt;b> &lt;c> &lt;d> &lt;e>\n\n*The walkthrough was cut here to fit GitHub's comment limit.*",
    );
    expect(comment).toContain("## Evidence\n\n- CI (not run by the agents)");
  });

  it("cuts between blocks, never inside a code fence", async () => {
    const block = "<<<<<<<<<<<<<<<<<<<<\n```mermaid\nflowchart LR\n  A --> B\n```";
    const body = Array.from({ length: 900 }, () => block).join("\n");

    await published({ report: explained({ body }) });

    const comment = commentsOnPr()[0]?.body ?? "";
    expect(comment.length).toBeLessThanOrEqual(65_536);
    expect(comment.length).toBeGreaterThan(64_000);
    const [kept] = comment.split(
      "\n\n*The walkthrough was cut here to fit GitHub's comment limit.*",
    );
    expect(kept).not.toBe(comment);
    expect(kept).toMatch(/(\n```|&lt;)$/);
    expect((kept?.match(/^```/gm)?.length ?? 0) % 2).toBe(0);
  });

  it("updates the PR's one walkthrough comment for a new head", async () => {
    await published();
    github.updatePullRequest(REPOSITORY, PR, { headSha: NEW_HEAD });

    const { task } = await published({
      head: NEW_HEAD,
      report: explained({ body: "Second head." }),
    });

    expect(task.publication?.delivered).toMatchObject({ walkthrough: { updated: true } });
    const comments = commentsOnPr();
    expect(comments).toHaveLength(1);
    expect(comments[0]?.edits).toBe(1);
    expect(comments[0]?.body).toContain("Second head.");
    expect(comments[0]?.body).toContain(`\`${NEW_HEAD.slice(0, 7)}\``);
  });

  it("replaces the head's walkthrough with the walkthrough of a manual explain task", async () => {
    await published();

    const { task } = await published({
      manual: { commentId: 9001, sender: "maintainer" },
      report: explained({ body: "Asked again." }),
    });

    expect(task.request.trigger).toEqual({ kind: "manual", commentId: 9001, sender: "maintainer" });
    expect(task.publication?.delivered).toMatchObject({ walkthrough: { updated: true } });
    const comments = commentsOnPr();
    expect(comments).toHaveLength(1);
    expect(comments[0]?.edits).toBe(1);
    expect(comments[0]?.body).toContain("Asked again.");
    expect(comments[0]?.body).toContain(`\`${HEAD.slice(0, 7)}\``);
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
