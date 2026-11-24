import { parseReviewReport, parseReviewResult } from "@access-guild/contracts/review-report";
import { delivery, issueCommentEvent, pullRequestEvent } from "@access-guild/github/deliveries";
import { publicationRecords } from "@access-guild/github/publication-record";
import {
  BRIDGE_PRINCIPAL,
  CRON_SECRET,
  type Rehearsal,
  startRehearsal,
} from "@access-guild/github/rehearsal";
import type { ReviewWorker } from "@access-guild/reviewer/review-worker";
import { type ReviewAnalysisResult, startReviewWorker } from "@access-guild/reviewer/review-worker";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

/**
 * The composed review journey at its public boundaries, as a rehearsal: a signed GitHub
 * delivery reaches the built bridge functions, which admit a Board review task on a local Board;
 * the reviewer's real Board worker claims, bounds, validates, stores and completes it (review
 * analysis is a deterministic stand-in: real Eve analysis is `verify --review`); the bridge's
 * publication watcher publishes the accepted report to the GitHub double. It proves the pieces
 * agree with each other, never hosted behavior.
 */
const PATCH =
  "@@ -1,2 +1,5 @@\n export function refund(amount) {\n+  if (amount < 0) throw new Error();\n+  pay(amount);\n+  return amount;\n }";

let rehearsal: Rehearsal;
let worker: ReviewWorker | undefined;
let pr = 30;

beforeEach(async () => {
  rehearsal = await startRehearsal();
  rehearsal.github.install(77, [1001], {
    metadata: "read",
    pull_requests: "write",
    contents: "read",
  });
});

afterEach(async () => {
  await worker?.stop();
  worker = undefined;
  await rehearsal.close();
});

function openPullRequest(body: string | null = null) {
  pr += 1;
  const fixture = {
    owner: "acme",
    repo: "web",
    repositoryId: 1001,
    number: pr,
    headSha: pr.toString(16).padStart(40, "e"),
    baseSha: "b".repeat(40),
    body,
    files: [{ filename: "src/refund.ts", patch: PATCH }],
  };
  rehearsal.github.addPullRequest(fixture);
  return fixture;
}

async function deliver(fixture: ReturnType<typeof openPullRequest>, tamper = false) {
  const sent = delivery(pullRequestEvent(fixture));
  const text = await sent.text();
  return fetch(rehearsal.webhookUrl, {
    method: "POST",
    headers: sent.headers,
    body: tamper ? text.replace('"opened"', '"reopened"') : text,
  });
}

const generalReview: ReviewAnalysisResult = {
  verdict: "FAIL",
  confidence: { score: 4, rationale: "The unchecked payment is in the diff." },
  explanation: "Adds a refund guard; a zero amount still reaches the payment provider.",
  coverage: { standards: "performed", spec: "unavailable" },
  findings: [
    {
      axis: "standards",
      severity: "blocking",
      title: "Zero refund accepted",
      detail: "A zero amount reaches the payment provider.",
      location: { path: "src/refund.ts", line: 3 },
      source: "AGENTS.md: validate money at the boundary",
    },
  ],
  limitations: ["Static inspection only: no project checks were run."],
  sessions: ["ses_journey_1"],
  inspection: { files: ["src/refund.ts", "AGENTS.md"], gaps: [] },
  ruleChanges: [],
};

function startReviewer(analysis = async () => generalReview) {
  worker = startReviewWorker({
    board: rehearsal.team.as("reviewer"),
    channel: "review",
    trustedProducer: BRIDGE_PRINCIPAL,
    analysis,
    retryDelayMs: 0,
    scanIntervalMs: 200,
    log: () => {},
  });
}

async function until<T>(read: () => Promise<T>, done: (value: T) => boolean, ms = 15_000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > deadline) throw new Error(`condition not met: ${JSON.stringify(value)}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

const thread = async (taskId: string) => rehearsal.team.thread(taskId, { limit: 100 });
const publisher = `${BRIDGE_PRINCIPAL}+github-publisher`;

describe("review journey rehearsal (built bridge, real reviewer worker, local Board)", () => {
  it("publishes the report the reviewer accepted for a signed PR event as one COMMENT review", async () => {
    await fetch(`${rehearsal.boardRouteUrl}/watchers`, { method: "POST" });
    const fixture = openPullRequest();
    const admitted = await deliver(fixture);
    expect(admitted.status).toBe(202);
    const { taskId } = (await admitted.json()) as { taskId: string };
    startReviewer();

    const records = await until(
      async () => publicationRecords((await thread(taskId)).replies, publisher),
      (found) => found.some((record) => record.status !== "pending"),
    );
    expect(records.at(-1)).toMatchObject({ status: "published" });
    const { message } = await thread(taskId);
    expect(message.task?.state).toBe("completed");
    const result = parseReviewResult(message.task?.result ?? "");
    const report = parseReviewReport(
      JSON.parse(await (await rehearsal.team.download(result.report.attachment)).text()),
    );
    expect(report.binding).toMatchObject({ taskId, attemptId: result.attemptId });
    const reviews = rehearsal.github.reviews("acme/web", fixture.number);
    expect(reviews).toHaveLength(1);
    expect(reviews[0]).toMatchObject({ event: "COMMENT", commitId: fixture.headSha });
    expect(reviews[0]?.comments.map((comment) => comment.line)).toEqual([3]);
  }, 30_000);

  it("never publishes a review whose execution failed: INCOMPLETE evidence on a failed task", async () => {
    await fetch(`${rehearsal.boardRouteUrl}/watchers`, { method: "POST" });
    const fixture = openPullRequest();
    const { taskId } = (await (await deliver(fixture)).json()) as { taskId: string };
    startReviewer(async () => {
      throw new Error("required rules could not be read");
    });

    const { message, replies } = await until(
      () => thread(taskId),
      (found) => found.message.task?.state === "failed",
    );
    expect(replies.map((reply) => reply.text).join("\n")).toContain("review-incomplete");
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(publicationRecords((await thread(taskId)).replies, publisher)).toEqual([]);
    expect(message.labels.publication).toBeUndefined();
    expect(rehearsal.github.reviews("acme/web", fixture.number)).toEqual([]);
  }, 30_000);

  it("publishes an INCOMPLETE report as not a full review, never as PASS", async () => {
    await fetch(`${rehearsal.boardRouteUrl}/watchers`, { method: "POST" });
    const fixture = openPullRequest();
    const { taskId } = (await (await deliver(fixture)).json()) as { taskId: string };
    startReviewer(async () => ({
      ...generalReview,
      verdict: "INCOMPLETE",
      findings: [],
      inspection: {
        files: ["AGENTS.md"],
        gaps: [{ path: "src/refund.ts", reason: "unreadable", detail: "read as binary" }],
      },
    }));

    const records = await until(
      async () => publicationRecords((await thread(taskId)).replies, publisher),
      (found) => found.some((record) => record.status !== "pending"),
    );
    expect(records.at(-1)).toMatchObject({ status: "published" });
    const [review] = rehearsal.github.reviews("acme/web", fixture.number);
    expect(review?.body).toContain("Assessment: INCOMPLETE");
    expect(review?.body).not.toContain("Assessment: PASS");
  }, 30_000);

  it("refuses a tampered delivery: no task, nothing for the reviewer to claim", async () => {
    const fixture = openPullRequest();
    const refused = await deliver(fixture, true);
    expect(refused.status).toBe(401);
    const { tasks } = await rehearsal.team.tasks.list({ channel: "review", state: "all" });
    expect(tasks).toEqual([]);
  });

  it("delivers a completion the reviewer made before it stopped, by scheduled recovery alone", async () => {
    // No watcher registered: the wake-up is missed, as a paused watcher or a lost event would.
    const fixture = openPullRequest();
    const { taskId } = (await (await deliver(fixture)).json()) as { taskId: string };
    startReviewer();
    await until(
      () => thread(taskId),
      (found) => found.message.task?.state === "completed",
    );
    await worker?.stop();
    worker = undefined;

    const run = await fetch(rehearsal.publicationRecoveryUrl, {
      headers: {
        "user-agent": "vercel-cron/1.0",
        "x-vercel-cron-schedule": "*/5 * * * *",
        authorization: `Bearer ${CRON_SECRET}`,
      },
    });
    expect(run.status).toBe(200);
    const records = publicationRecords((await thread(taskId)).replies, publisher);
    expect(records.at(-1)).toMatchObject({ status: "published", delivery: { by: "scheduled" } });
    expect(rehearsal.github.reviews("acme/web", fixture.number)).toHaveLength(1);
  }, 30_000);

  it("keeps duplicate deliveries to one review, and an authorized re-review to a distinct one", async () => {
    await fetch(`${rehearsal.boardRouteUrl}/watchers`, { method: "POST" });
    const fixture = openPullRequest();
    const first = (await (await deliver(fixture)).json()) as { taskId: string };
    const replay = (await (await deliver(fixture)).json()) as { taskId: string };
    expect(replay.taskId).toBe(first.taskId);
    rehearsal.github.grantRole(1001, "maintainer", "write");
    const command = delivery(
      issueCommentEvent(fixture, {
        commentId: 7001,
        body: "@reviewer review\nthe spec changed",
        author: { login: "maintainer", id: 5001 },
      }),
    );
    const manual = await fetch(rehearsal.webhookUrl, {
      method: "POST",
      headers: command.headers,
      body: await command.text(),
    });
    expect(manual.status).toBe(202);
    const { taskId: rerun } = (await manual.json()) as { taskId: string };
    expect(rerun).not.toBe(first.taskId);
    startReviewer();

    for (const taskId of [first.taskId, rerun]) {
      await until(
        async () => publicationRecords((await thread(taskId)).replies, publisher),
        (found) => found.some((record) => record.status === "published"),
      );
    }
    const reviews = rehearsal.github.reviews("acme/web", fixture.number);
    expect(reviews).toHaveLength(2);
    expect(reviews.map((review) => review.commitId)).toEqual([fixture.headSha, fixture.headSha]);
    // The reviewer may finish the two tasks in either order; each needs its own review.
    for (const taskId of [first.taskId, rerun]) {
      expect(reviews.filter((review) => review.body.includes(`task=${taskId} `))).toHaveLength(1);
    }
  }, 30_000);

  it("recovers delivery after a GitHub outage from the saved report, with the reviewer offline", async () => {
    await fetch(`${rehearsal.boardRouteUrl}/watchers`, { method: "POST" });
    const fixture = openPullRequest();
    const { taskId } = (await (await deliver(fixture)).json()) as { taskId: string };
    let analyses = 0;
    rehearsal.github.outage = 503;
    startReviewer(async () => {
      analyses++;
      return generalReview;
    });
    const pending = await until(
      async () => publicationRecords((await thread(taskId)).replies, publisher),
      (found) => found.some((record) => record.cause === "unavailable"),
    );
    expect(pending.at(-1)).toMatchObject({ status: "pending", cause: "unavailable" });
    await worker?.stop();
    worker = undefined;
    const completed = (await thread(taskId)).message.task;
    rehearsal.github.outage = null;

    const run = await fetch(rehearsal.publicationRecoveryUrl, {
      method: "POST",
      headers: { authorization: `Bearer ${CRON_SECRET}` },
    });
    expect(run.status).toBe(200);
    const records = publicationRecords((await thread(taskId)).replies, publisher);
    expect(records.at(-1)).toMatchObject({ status: "published", delivery: { attempt: 2 } });
    expect(rehearsal.github.reviews("acme/web", fixture.number)).toHaveLength(1);
    expect(analyses).toBe(1);
    const after = (await thread(taskId)).message.task;
    expect(after).toMatchObject({ state: "completed", epoch: completed?.epoch });
    expect(after?.result).toBe(completed?.result);
  }, 30_000);

  it("withholds a completed review once a newer head superseded it, and reviews the new head", async () => {
    const fixture = openPullRequest();
    const { taskId } = (await (await deliver(fixture)).json()) as { taskId: string };
    startReviewer();
    await until(
      () => thread(taskId),
      (found) => found.message.task?.state === "completed",
    );
    const pushed = { ...fixture, headSha: "f".repeat(40) };
    rehearsal.github.updatePullRequest("acme/web", fixture.number, { headSha: pushed.headSha });
    const sent = delivery(pullRequestEvent(pushed, { action: "synchronize" }));
    const next = await fetch(rehearsal.webhookUrl, {
      method: "POST",
      headers: sent.headers,
      body: await sent.text(),
    });
    const { taskId: newTask } = (await next.json()) as { taskId: string };
    await fetch(`${rehearsal.boardRouteUrl}/watchers`, { method: "POST" });
    await until(
      () => thread(newTask),
      (found) => found.message.task?.state === "completed",
    );
    await fetch(rehearsal.publicationRecoveryUrl, {
      method: "POST",
      headers: { authorization: `Bearer ${CRON_SECRET}` },
    });
    const old = publicationRecords((await thread(taskId)).replies, publisher);
    expect(old.at(-1)).toMatchObject({ status: "withheld", cause: "stale" });
    const fresh = await until(
      async () => publicationRecords((await thread(newTask)).replies, publisher),
      (found) => found.some((record) => record.status === "published"),
    );
    expect(fresh.at(-1)?.reviewedHead).toBe(pushed.headSha);
    const reviews = rehearsal.github.reviews("acme/web", fixture.number);
    expect(reviews.map((review) => review.commitId)).toEqual([pushed.headSha]);
  }, 30_000);
});
