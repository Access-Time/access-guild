import { type Board, board, type MessageView, type Watcher } from "@vercel/board";
import { local } from "@vercel/board/backend-local";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { BridgeConfig } from "./admission.ts";
import {
  PUBLISHER_PROFILE,
  type PublicationOutcome,
  publicationWatcher,
  publishCompletedReview,
} from "./publication.ts";
import { type PublicationRecord, publicationRecords } from "./publication-record.ts";
import { createPublicationRecoveryHandler } from "./publication-recovery.ts";
import { type GitHubDouble, startGitHubDouble } from "./test-support/github-double.ts";
import {
  addReviewedPullRequest,
  bridgeConfig,
  CHANNEL,
  type Completion,
  completedReview as completed,
  failingReport,
  HEAD,
  NEW_HEAD,
  REVIEWER_ACTOR,
  WEB,
} from "./test-support/review-results.ts";

let github: GitHubDouble;
let team: Board;
let bridge: Board;
let reviewer: Board;
let logs: Record<string, unknown>[];
let settings: Partial<BridgeConfig>;
/** `missed` drops the publication watcher's wake-ups, as a bridge that was down misses them. */
let wakeups: "delivered" | "missed";
/** The publisher's own Board handle, as the watcher acts: the actor recovery writes as too. */
let publisher: Board | undefined;
let current: symbol;

beforeEach(async () => {
  logs = [];
  settings = {};
  wakeups = "delivered";
  publisher = undefined;
  github = await startGitHubDouble();
  addReviewedPullRequest(github);
  const watcher = publicationWatcher(options());
  // Earlier tests' boards keep running their watchers: only this test's may set the handle.
  const generation = Symbol("test");
  current = generation;
  const observed: Watcher = {
    tail: watcher.tail,
    run: async (context) => {
      if (current !== generation) return;
      publisher ??= context.board;
      if (wakeups === "missed") return;
      await watcher.run(context);
    },
  };
  team = board({ backend: local({ memory: true }), watch: { [PUBLISHER_PROFILE]: observed } });
  bridge = team.as("github-bridge");
  reviewer = team.as("reviewer");
});

afterEach(async () => {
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

function completedReview(change: Partial<Completion> = {}): Promise<string> {
  return completed({ producer: bridge, as: reviewer, ...change });
}

/** The publisher's handle, once the watcher has seen the review channel. */
async function publisherBoard(): Promise<Board> {
  for (let tries = 0; !publisher && tries < 100; tries++) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  if (!publisher) throw new Error("the publication watcher never ran");
  return publisher;
}

async function thread(taskId: string): Promise<{ root: MessageView; replies: MessageView[] }> {
  const { message, replies } = await bridge.thread(taskId, { limit: 100 });
  return { root: message, replies };
}

async function records(taskId: string): Promise<PublicationRecord[]> {
  const { actor } = await (await publisherBoard()).me();
  return publicationRecords((await thread(taskId)).replies, actor);
}

/** Waits until the task's latest publication record satisfies `done`. */
async function until(
  taskId: string,
  done: (latest: PublicationRecord | undefined) => boolean,
  timeoutMs = 5_000,
): Promise<PublicationRecord[]> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const found = await records(taskId);
    if (done(found.at(-1)) || Date.now() > deadline) return found;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/** Handles the task's completion as a wake-up would, as the publisher. */
async function deliverCompletion(taskId: string): Promise<PublicationOutcome> {
  const { root } = await thread(taskId);
  return publishCompletedReview(
    {
      taskId,
      epoch: root.task?.epoch ?? 0,
      result: root.task?.result ?? null,
      completedBy: REVIEWER_ACTOR,
    },
    { ...options(), board: await publisherBoard() },
  );
}

const reviewsOnPr = () => github.reviews(WEB.fullName, 12);

/** What the reviewer's side of the task looks like: its state, claims and result. */
async function reviewWork(taskId: string) {
  const { root, replies } = await thread(taskId);
  return {
    state: root.task?.state,
    epoch: root.task?.epoch,
    result: root.task?.result,
    reviewerReplies: replies.filter((reply) => reply.by.actor === REVIEWER_ACTOR).length,
  };
}

describe("replayed and concurrent notifications", () => {
  it("publishes one review when the same completion is handled concurrently and replayed", async () => {
    wakeups = "missed";
    const taskId = await completedReview();
    const work = await reviewWork(taskId);

    const outcomes = await Promise.all([
      deliverCompletion(taskId),
      deliverCompletion(taskId),
      deliverCompletion(taskId),
    ]);
    const replayed = await deliverCompletion(taskId);

    expect(reviewsOnPr()).toHaveLength(1);
    expect(outcomes.filter((outcome) => outcome === "published")).toHaveLength(1);
    expect(replayed).toBe("already-published");
    const found = await records(taskId);
    expect(found.filter((record) => record.status === "published")).toHaveLength(1);
    expect(found.at(-1)?.review?.id).toBe(reviewsOnPr()[0]?.id);
    expect(await reviewWork(taskId)).toEqual(work);
  });

  it("is not woken again by its own publication records, and admits no review task", async () => {
    const taskId = await completedReview();
    await until(taskId, (latest) => latest?.status === "published");
    await new Promise((resolve) => setTimeout(resolve, 300));

    const runs = logs.filter((entry) => entry.event === "publication");
    expect(runs).toEqual([expect.objectContaining({ outcome: "published", taskId })]);
    const { tasks } = await bridge.tasks.list({ channel: CHANNEL, state: "all" });
    expect(tasks).toHaveLength(1);
    expect(reviewsOnPr()).toHaveLength(1);
  });
});

const SECRET = "cron-secret-for-tests-0123456789";

/** Publication recovery as Vercel's scheduler invokes it: GET with the project's `CRON_SECRET`. */
function scheduledRun(authorization: string | null = `Bearer ${SECRET}`): Request {
  const headers = new Headers({
    "user-agent": "vercel-cron/1.0",
    "x-vercel-cron-schedule": "*/5 * * * *",
  });
  if (authorization !== null) headers.set("authorization", authorization);
  return new Request("https://bridge.test/api/github/publication-recovery", { headers });
}

/** The same run started by the operator, after a deploy or a fix, optionally for one task. */
function operatorRun(query = ""): Request {
  return new Request(`https://bridge.test/api/github/publication-recovery${query}`, {
    method: "POST",
    headers: { authorization: `Bearer ${SECRET}` },
  });
}

interface RecoveryAnswer {
  outcome: string;
  run: string;
  tasks: { taskId: string; outcome: string; reason?: string }[];
  unreached?: number;
}

/**
 * Runs publication recovery as the deployed route would, with its clock `laterMs` ahead, past
 * the time any earlier run could still be writing.
 */
async function recover(
  request: Request,
  laterMs = 0,
  maxDeliveryAttempts?: number,
  limits: { listPageSize?: number; tasksPerRun?: number } = {},
) {
  if (!("scheduledRunSecret" in settings)) settings.scheduledRunSecret = SECRET;
  const handler = createPublicationRecoveryHandler({
    ...options(),
    publisher: () => publisherBoard(),
    now: () => Date.now() + laterMs,
    completionLookupMs: 1_000,
    ...(maxDeliveryAttempts ? { maxDeliveryAttempts } : {}),
    ...limits,
  });
  const response = await handler(request);
  return { status: response.status, body: (await response.json()) as RecoveryAnswer };
}

describe("missed wake-ups", () => {
  it("publishes a completion whose wake-up was missed on the next scheduled run, from the saved report", async () => {
    wakeups = "missed";
    const taskId = await completedReview();
    const work = await reviewWork(taskId);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(reviewsOnPr()).toEqual([]);

    const { status, body } = await recover(scheduledRun());

    expect(status).toBe(200);
    expect(body.run).toBe("scheduled");
    expect(body.tasks).toEqual([expect.objectContaining({ taskId, outcome: "published" })]);
    expect(reviewsOnPr()).toHaveLength(1);
    const found = await records(taskId);
    expect(found.at(-1)).toMatchObject({
      status: "published",
      delivery: { attempt: 1, by: "scheduled" },
      review: { id: reviewsOnPr()[0]?.id },
    });
    expect((await thread(taskId)).root.labels.publication).toBe("published");
    expect(await reviewWork(taskId)).toEqual(work);

    const again = await recover(scheduledRun());
    expect(again.body.tasks).toEqual([]);
    expect(reviewsOnPr()).toHaveLength(1);
  });

  it("refuses runs without the CRON_SECRET, and a bridge without one", async () => {
    wakeups = "missed";
    await completedReview();

    const unauthenticated = await recover(scheduledRun(null));
    expect(unauthenticated.status).toBe(401);
    expect(unauthenticated.body).toMatchObject({ reason: "missing or wrong CRON_SECRET" });
    expect((await recover(scheduledRun("Bearer wrong-secret-0123456789abc"))).status).toBe(401);
    settings.scheduledRunSecret = "";
    expect((await recover(scheduledRun())).status).toBe(500);
    expect(reviewsOnPr()).toEqual([]);
  });

  it("reaches a missed completion older than the tasks one run handles, over successive runs", async () => {
    wakeups = "missed";
    const missed = [await completedReview(), await completedReview(), await completedReview()];
    // Let the dropped wake-ups pass before the watcher answers again.
    await new Promise((resolve) => setTimeout(resolve, 300));
    wakeups = "delivered";
    // Later completions the watcher published: more recently active than the missed ones.
    for (let n = 0; n < 3; n++) {
      const taskId = await completedReview({ labels: { trigger: "manual" } });
      await until(taskId, (latest) => latest?.status === "published");
    }
    const small = { listPageSize: 2, tasksPerRun: 2 };

    const first = await recover(scheduledRun(), 0, undefined, small);
    expect(first.status).toBe(503);
    expect(first.body.tasks.map((task) => task.taskId)).toEqual(missed.slice(0, 2));
    expect(first.body.unreached).toBe(1);

    const second = await recover(scheduledRun(), 0, undefined, small);
    expect(second.status).toBe(200);
    expect(second.body.tasks).toEqual([
      expect.objectContaining({ taskId: missed[2], outcome: "published" }),
    ]);
    for (const taskId of missed) {
      expect((await thread(taskId)).root.labels.publication).toBe("published");
    }
    expect(reviewsOnPr()).toHaveLength(6);
  });

  it("withholds a missed completion by anyone but the authorized reviewer, read from Board's feed", async () => {
    wakeups = "missed";
    const taskId = await completedReview({ as: team.as("intruder") });

    const { body } = await recover(scheduledRun());

    expect(body.tasks).toEqual([expect.objectContaining({ taskId, outcome: "withheld" })]);
    expect(reviewsOnPr()).toEqual([]);
    expect((await records(taskId)).at(-1)).toMatchObject({
      status: "withheld",
      cause: "authority",
    });
  });
});

/** Fault injection at the Board client: the process dies as it writes a record with this suffix. */
function dyingBefore(suffix: string, handle: Board): Board {
  return new Proxy(handle, {
    get(target, property) {
      if (property === "reply") {
        return async (id: string, input: Parameters<Board["reply"]>[1]) => {
          if (typeof input === "object" && input.id?.endsWith(suffix)) {
            throw new Error("process killed");
          }
          return target.reply(id, input);
        };
      }
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

const reviewWrites = () =>
  github.calls.filter((call) => call.method === "POST" && call.path.endsWith("/reviews"));

describe("interrupted delivery", () => {
  it("leaves pending delivery with its retry context on Board through a GitHub outage, then recovers it from the same report", async () => {
    github.outage = 503;
    const taskId = await completedReview();
    const work = await reviewWork(taskId);
    const during = await until(taskId, (latest) => latest?.cause === "unavailable");

    expect(reviewsOnPr()).toEqual([]);
    expect(during.at(-1)).toMatchObject({
      status: "pending",
      cause: "unavailable",
      delivery: { attempt: 1, by: "watcher" },
    });
    expect(during.at(-1)?.reason).toContain("GitHub answered 503");
    expect(during.at(-1)?.reason).toContain("publication recovery retries");
    expect((await thread(taskId)).root.labels.publication).toBe("pending");

    github.outage = null;
    const { body } = await recover(scheduledRun());

    expect(body.tasks).toEqual([expect.objectContaining({ taskId, outcome: "published" })]);
    expect(reviewsOnPr()).toHaveLength(1);
    expect((await records(taskId)).at(-1)).toMatchObject({
      status: "published",
      delivery: { attempt: 2, by: "scheduled" },
    });
    expect(await reviewWork(taskId)).toEqual(work);
  });

  it("finds the review GitHub accepted when the write timed out and the check failed too, instead of posting again", async () => {
    let lost = false;
    github.afterReviewCreated = () => {
      if (lost) return;
      lost = true;
      // The answer is lost, and GitHub stays unreachable for the rest of this attempt.
      github.outage = 503;
      throw new Error("connection lost");
    };
    const taskId = await completedReview();
    const during = await until(taskId, (latest) => latest?.cause === "unavailable");
    expect(during.at(-1)).toMatchObject({ status: "pending", cause: "unavailable" });
    const accepted = reviewsOnPr();
    expect(accepted).toHaveLength(1);

    github.outage = null;
    const { body } = await recover(scheduledRun());

    expect(body.tasks).toEqual([expect.objectContaining({ taskId, outcome: "published" })]);
    expect(reviewsOnPr()).toEqual(accepted);
    expect(reviewWrites()).toHaveLength(1);
    expect((await records(taskId)).at(-1)).toMatchObject({
      status: "published",
      review: { id: accepted[0]?.id, url: expect.stringContaining(`${accepted[0]?.id}`) },
    });
  });

  it("recovers the review a crash left unrecorded, without reposting or touching the completed task", async () => {
    wakeups = "missed";
    const taskId = await completedReview();
    const work = await reviewWork(taskId);
    const { root } = await thread(taskId);
    await expect(
      publishCompletedReview(
        {
          taskId,
          epoch: root.task?.epoch ?? 0,
          result: root.task?.result ?? null,
          completedBy: REVIEWER_ACTOR,
        },
        { ...options(), board: dyingBefore(":published", await publisherBoard()) },
      ),
    ).rejects.toThrow("process killed");
    const written = reviewsOnPr();
    expect(written).toHaveLength(1);
    expect((await records(taskId)).map((record) => record.status)).toEqual(["pending"]);

    // A run while the crashed attempt could still be writing leaves it alone.
    const early = await recover(scheduledRun());
    expect(early.body.tasks).toEqual([expect.objectContaining({ taskId, outcome: "in-progress" })]);
    expect(reviewsOnPr()).toEqual(written);

    // A push after the review landed does not hide it: it is this publication's, already made.
    github.updatePullRequest(WEB.fullName, 12, { headSha: NEW_HEAD });
    const later = await recover(scheduledRun(), 121_000);

    expect(later.body.tasks).toEqual([expect.objectContaining({ taskId, outcome: "published" })]);
    expect(reviewsOnPr()).toEqual(written);
    expect(reviewWrites()).toHaveLength(1);
    expect((await records(taskId)).at(-1)).toMatchObject({
      status: "published",
      delivery: { attempt: 2, by: "scheduled" },
      review: { id: written[0]?.id },
    });
    expect((await thread(taskId)).root.labels.publication).toBe("published");
    expect(await reviewWork(taskId)).toEqual(work);
  });

  it("records a recovered review without undoing the newer review published since", async () => {
    wakeups = "missed";
    const approving = (changed: string) => (id: string) => ({
      ...failingReport(id),
      verdict: "PASS" as const,
      findings: [],
      walkthrough: { changed, works: "It works." },
    });
    const first = await completedReview({ report: approving("First review.") });
    const { root } = await thread(first);
    await expect(
      publishCompletedReview(
        {
          taskId: first,
          epoch: root.task?.epoch ?? 0,
          result: root.task?.result ?? null,
          completedBy: REVIEWER_ACTOR,
        },
        { ...options(), board: dyingBefore(":published", await publisherBoard()) },
      ),
    ).rejects.toThrow("process killed");
    const second = await completedReview({
      report: approving("Second review."),
      labels: { trigger: "manual" },
    });
    expect(await deliverCompletion(second)).toBe("published");
    const [earlier, newer] = reviewsOnPr();
    expect([earlier?.state, newer?.state]).toEqual(["DISMISSED", "APPROVED"]);
    const reactionsBefore = github.calls.filter((call) => call.path.includes("/reactions"));

    const { body } = await recover(scheduledRun(), 121_000);

    expect(body.tasks).toEqual([expect.objectContaining({ taskId: first, outcome: "published" })]);
    expect((await records(first)).at(-1)).toMatchObject({
      status: "published",
      review: { id: earlier?.id },
    });
    expect(reviewsOnPr().map((review) => review.state)).toEqual(["DISMISSED", "APPROVED"]);
    const comments = github.issueComments(WEB.fullName, 12);
    expect(comments).toHaveLength(1);
    expect(comments[0]?.body).toContain("Second review.");
    expect(github.calls.filter((call) => call.path.includes("/reactions"))).toEqual(
      reactionsBefore,
    );
  });

  it("gives up as failed after its delivery attempts, keeping the task completed", async () => {
    github.outage = 503;
    const taskId = await completedReview();
    await until(taskId, (latest) => latest?.cause === "unavailable");

    const { body } = await recover(scheduledRun(), 0, 2);

    expect(body.tasks).toEqual([expect.objectContaining({ taskId, outcome: "failed" })]);
    expect((await records(taskId)).at(-1)).toMatchObject({
      status: "failed",
      cause: "unavailable",
      reason: expect.stringContaining("gave up after 2 delivery attempts"),
    });
    expect((await thread(taskId)).root.task?.state).toBe("completed");
    expect((await recover(scheduledRun(), 0, 2)).body.tasks).toEqual([]);
  });
});

describe("nonretryable failures", () => {
  it("records failed delivery with its cause for the operator, never retries it on schedule, and redelivers on the operator's request", async () => {
    github.install(77, [WEB.id], { metadata: "read", pull_requests: "read" });
    const taskId = await completedReview();
    const work = await reviewWork(taskId);
    const found = await until(taskId, (latest) => latest?.status === "failed");
    expect(found.at(-1)).toMatchObject({ status: "failed", cause: "permission" });
    expect((await thread(taskId)).root.labels.publication).toBe("failed");

    const scheduled = await recover(scheduledRun(), 121_000);
    expect(scheduled.body.tasks).toEqual([]);
    const operatorWithoutRedeliver = await recover(operatorRun(`?task=${taskId}`), 121_000);
    expect(operatorWithoutRedeliver.body.tasks).toEqual([
      expect.objectContaining({ taskId, outcome: "ignored" }),
    ]);
    expect(reviewWrites()).toEqual([]);

    github.install(77, [WEB.id], { metadata: "read", pull_requests: "write" });
    const fixed = await recover(operatorRun(`?task=${taskId}&redeliver=1`));

    expect(fixed.body.run).toBe("operator");
    expect(fixed.body.tasks).toEqual([expect.objectContaining({ taskId, outcome: "published" })]);
    expect(reviewsOnPr()).toHaveLength(1);
    expect((await records(taskId)).at(-1)).toMatchObject({
      status: "published",
      delivery: { attempt: 2, by: "operator" },
    });
    expect(await reviewWork(taskId)).toEqual(work);
  });

  it("refuses a redelivery that names no task", async () => {
    expect((await recover(operatorRun("?redeliver=1"))).status).toBe(400);
  });
});

describe("currency during recovery", () => {
  it("withholds a missed result the bridge superseded before recovery reached it", async () => {
    wakeups = "missed";
    const taskId = await completedReview();
    github.updatePullRequest(WEB.fullName, 12, { headSha: NEW_HEAD });
    await bridge.label(taskId, { set: { "superseded-by": NEW_HEAD } });

    const { body } = await recover(scheduledRun());

    expect(body.tasks).toEqual([expect.objectContaining({ taskId, outcome: "withheld" })]);
    expect(reviewsOnPr()).toEqual([]);
    expect((await records(taskId)).at(-1)).toMatchObject({ status: "withheld", cause: "stale" });
  });

  it("publishes an intentional new attempt at the unchanged head as its own review", async () => {
    wakeups = "missed";
    const first = await completedReview();
    const second = await completedReview({ labels: { trigger: "manual" } });

    const { body } = await recover(scheduledRun());

    expect(body.tasks.map((task) => task.outcome)).toEqual(["published", "published"]);
    const reviews = reviewsOnPr();
    expect(reviews).toHaveLength(2);
    expect(reviews.map((review) => review.commitId)).toEqual([HEAD, HEAD]);
    expect(reviews.some((review) => review.body.includes(`task=${first} `))).toBe(true);
    expect(reviews.some((review) => review.body.includes(`task=${second} `))).toBe(true);
  });
});
