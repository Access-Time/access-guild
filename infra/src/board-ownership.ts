import { formatReviewTaskText, type ReviewRequest } from "@access-guild/contracts";
import { parseReviewResult } from "@access-guild/contracts/review-report";
import { type Board, BoardError, type ClaimedTask, type MessageView } from "@vercel/board";
import type { SessionReference } from "./evidence.ts";

/** What the ownership scenarios need from the surrounding hosted acceptance run. */
export interface OwnershipContext {
  /** Your Vercel login on the team board, as observer. */
  operator: Board;
  /** The trusted producer profile of your principal. */
  producer: Board;
  channel: string;
  /** The actor the reviewer container writes as (`<principal>+<profile>`). */
  reviewerActor: string;
  /** Builds a synthetic review request for this run. */
  request(label: string): ReviewRequest;
  /** Seconds to wait for the reviewer after a lease has run out. */
  waitSeconds: number;
  record(name: string, pass: boolean, detail?: unknown): boolean;
  reviewerLogs(): string;
  sessions(): SessionReference[];
}

export interface OwnershipEvidence {
  leaseSeconds: number;
  tasks: {
    scenario: string;
    task: string;
    state: string | undefined;
    reason: string | null | undefined;
    result: string | null | undefined;
    thread: { id: string; by: string; createdAt: string; text: string; attachments: string[] }[];
  }[];
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * An attempt record exactly as a reviewer process writes it before reasoning (the reviewer's
 * `review-attempt` block): the acceptance run writes it as the reviewer's own actor, standing in
 * for a reviewer process that crashed mid-attempt.
 */
function crashedAttempt(
  task: string,
  request: ReviewRequest,
  attempt: number,
  budgetStartedAt: string,
): string {
  const record = {
    taskId: task,
    attemptId: `review-${task}-e1-a${attempt}`,
    requestId: request.requestId,
    repository: { id: request.repository.id, fullName: request.repository.fullName },
    pullRequest: {
      number: request.pullRequest.number,
      headSha: request.pullRequest.head.sha,
      baseSha: request.pullRequest.base.sha,
    },
    attempt,
    startedAt: new Date().toISOString(),
    budgetStartedAt,
    claimEpoch: 1,
  };
  return [
    `board-verify: stand-in for a reviewer process that crashed during attempt ${record.attemptId}.`,
    "",
    "```review-attempt",
    JSON.stringify(record, null, 2),
    "```",
  ].join("\n");
}

const records = (text: string, kind: string): Record<string, unknown>[] =>
  [...text.matchAll(new RegExp(`\`\`\`${kind}\\n([\\s\\S]*?)\\n\`\`\``, "g"))].flatMap(
    ([, body]) => {
      try {
        return [JSON.parse(body ?? "") as Record<string, unknown>];
      } catch {
        return [];
      }
    },
  );

/** Claims a task as the reviewer's own actor with the shortest lease the board grants. */
async function claimShort(handle: Board, id: string): Promise<ClaimedTask> {
  let last: unknown;
  for (const lease of [30, 60]) {
    try {
      return await handle.tasks.claim(id, { lease });
    } catch (error) {
      last = error;
      if (!(error instanceof BoardError && error.status === 400)) throw error;
    }
  }
  throw last;
}

const claimLost = async (write: () => Promise<unknown>) => {
  try {
    await write();
    return "accepted";
  } catch (error) {
    return error instanceof BoardError ? error.code : String(error);
  }
};

/**
 * Hosted ownership and bounds: a competing claim by another process of the reviewer's own actor
 * holds trusted tasks, as a reviewer process that crashed mid-attempt would, then lets their
 * short leases run out. The real reviewer container must take each over only after expiry,
 * continue the recorded attempt count and execution budget instead of resetting them, fail a task
 * whose retries or deadline are spent with INCOMPLETE evidence and no model session, and the
 * stale claim must be refused when it tries to settle the task afterwards. Board's lease and
 * fencing semantics are the hosted board's own; nothing here is simulated locally.
 */
export async function ownershipAcceptance(ctx: OwnershipContext): Promise<OwnershipEvidence> {
  const { operator, producer, channel, reviewerActor, record } = ctx;
  const me = await operator.me();
  const [principal, profile] = reviewerActor.split("+");
  const evidence: OwnershipEvidence = { leaseSeconds: 0, tasks: [] };
  if (principal !== me.principal || !profile) {
    record("ownership scenarios run as the reviewer's own actor", false, {
      reviewerActor,
      you: me.principal,
      hint: "run the reviewer with your own login (`pnpm factory board-setup --vercel-login`) for this part",
    });
    return evidence;
  }
  const crashed = operator.as(profile);
  const overdue = new Date(Date.now() - 25 * 60_000).toISOString();
  const now = new Date().toISOString();
  const scenarios = [
    { scenario: "takeover", label: "takeover", crashedAttempts: 1, budgetStartedAt: now },
    { scenario: "retries spent", label: "retries", crashedAttempts: 3, budgetStartedAt: now },
    {
      scenario: "deadline passed",
      label: "deadline",
      crashedAttempts: 1,
      budgetStartedAt: overdue,
    },
  ];
  const sessionsBefore = new Set(ctx.sessions().map((s) => s.sessionId));
  const held: {
    scenario: string;
    task: MessageView;
    request: ReviewRequest;
    claim: ClaimedTask | null;
    raced: string | null;
    budgetStartedAt: string;
  }[] = [];
  for (const { scenario, label, crashedAttempts, budgetStartedAt } of scenarios) {
    const request = ctx.request(`ownership-${label}`);
    const { task } = await producer.tasks.create(channel, {
      text: formatReviewTaskText(request),
      labels: {
        kind: "review",
        repository: request.repository.fullName,
        pr: String(request.pullRequest.number),
        head: request.pullRequest.head.sha,
        trigger: request.trigger.kind,
        acceptance: "board-verify",
      },
      id: request.requestId,
      noSync: true,
    });
    // Races the reviewer, which hears of the new task through its event feed.
    let claim: ClaimedTask | null = null;
    let raced: string | null = null;
    try {
      claim = await claimShort(crashed, task.id);
      evidence.leaseSeconds = Math.round((Date.parse(claim.until) - Date.now()) / 1000);
      for (let n = 1; n <= crashedAttempts; n += 1) {
        await crashed.reply(task.id, {
          text: crashedAttempt(task.id, request, n, budgetStartedAt),
          noSync: true,
        });
      }
    } catch (error) {
      raced = error instanceof BoardError ? error.code : String(error);
    }
    held.push({ scenario, task, request, claim, raced, budgetStartedAt });
  }

  const owners = held.map(({ scenario, task, claim, raced }) => ({
    scenario,
    task: task.id,
    competingClaim: claim ? { epoch: claim.epoch, until: claim.until } : { refused: raced },
  }));
  record(
    "racing claims on a new trusted task leave exactly one owner",
    held.every(({ claim, raced }) => (claim !== null) !== (raced !== null)),
    { owners },
  );
  if (held.some(({ claim }) => claim === null)) {
    record("competing claims held every scenario's task", false, {
      owners,
      hint: "the reviewer claimed first; rerun",
    });
    return evidence;
  }

  // While the competing claims hold, the reviewer must not work the tasks.
  await sleep(10_000);
  const during = await Promise.all(held.map(({ task }) => operator.thread(task.id)));
  record(
    "the reviewer starts no attempt on a task another process holds",
    during.every(
      ({ message, replies }) =>
        message.task?.state === "claimed" &&
        message.task.epoch === 1 &&
        !replies.some((reply) =>
          records(reply.text, "review-attempt").some((r) => r.claimEpoch !== 1),
        ),
    ),
    { states: during.map(({ message }) => [message.id, message.task?.state, message.task?.epoch]) },
  );

  const settledStates = ["completed", "failed", "canceled", "blocked"];
  const waitUntil = Date.now() + (evidence.leaseSeconds + ctx.waitSeconds) * 1000;
  let threads = during;
  while (Date.now() < waitUntil) {
    threads = await Promise.all(held.map(({ task }) => operator.thread(task.id)));
    if (threads.every(({ message }) => settledStates.includes(message.task?.state ?? ""))) break;
    await sleep(5_000);
  }
  const logs = ctx.reviewerLogs();
  const newSessions = ctx.sessions().filter((s) => !sessionsBefore.has(s.sessionId));

  for (const [index, { scenario, task, claim, budgetStartedAt }] of held.entries()) {
    const { message, replies } = threads[index] as (typeof threads)[number];
    const state = message.task;
    const reviewerRecords = replies.flatMap((reply) =>
      reply.by.actor === reviewerActor
        ? records(reply.text, "review-attempt").filter((r) => r.claimEpoch !== 1)
        : [],
    );
    const sessionsForTask = newSessions.filter((s) => s.attempt?.startsWith(`review-${task.id}-`));
    if (scenario === "takeover") {
      const taken = reviewerRecords[0];
      let result: ReturnType<typeof parseReviewResult> | undefined;
      try {
        result = parseReviewResult(state?.result ?? "");
      } catch {}
      record(
        "after the competing lease ran out, the reviewer took the task over and continued its execution budget (attempt 2, same start)",
        state?.state === "completed" &&
          (state?.epoch ?? 0) >= 2 &&
          taken?.attempt === 2 &&
          taken?.budgetStartedAt === budgetStartedAt &&
          result?.attemptId === taken?.attemptId,
        {
          task: task.id,
          state: state?.state,
          epoch: state?.epoch,
          attempt: taken?.attempt,
          attemptId: taken?.attemptId,
          budgetStartedAt: taken?.budgetStartedAt,
          recordedBudgetStart: budgetStartedAt,
          resultAttempt: result?.attemptId,
          sessions: sessionsForTask.map((s) => s.sessionId),
        },
      );
    } else {
      const incomplete = replies
        .filter((reply) => reply.by.actor === reviewerActor)
        .flatMap((reply) => records(reply.text, "review-incomplete"))[0];
      const cause = scenario === "retries spent" ? "retries" : "deadline";
      record(
        `${scenario} on recovery: the reviewer failed the task with INCOMPLETE evidence and no model session`,
        state?.state === "failed" &&
          state.result === null &&
          incomplete?.verdict === "INCOMPLETE" &&
          incomplete?.cause === cause &&
          reviewerRecords.length === 0 &&
          sessionsForTask.length === 0,
        {
          task: task.id,
          state: state?.state,
          reason: state?.reason,
          evidenceCause: incomplete?.cause,
          attempts: Array.isArray(incomplete?.attempts) ? incomplete.attempts.length : null,
          newAttempts: reviewerRecords.length,
          sessions: sessionsForTask.map((s) => s.sessionId),
        },
      );
    }
    // The stale claim tries to settle the task after the reviewer did.
    const completeAs = await claimLost(() =>
      (claim as ClaimedTask).complete('{"stale":"board-verify"}'),
    );
    const failAs = await claimLost(() => (claim as ClaimedTask).fail("board-verify stale owner"));
    const after = (await operator.thread(task.id)).message.task;
    record(
      `${scenario}: the stale claim cannot complete or fail the task, and its result stays`,
      completeAs === "claim_lost" &&
        failAs === "claim_lost" &&
        after?.state === state?.state &&
        after?.result === state?.result &&
        after?.reason === state?.reason,
      { task: task.id, complete: completeAs, fail: failAs, state: after?.state },
    );
    evidence.tasks.push({
      scenario,
      task: task.id,
      state: after?.state,
      reason: after?.reason,
      result: after?.result,
      thread: replies.map((reply) => ({
        id: reply.id,
        by: reply.by.actor,
        createdAt: reply.createdAt,
        text: reply.text,
        attachments: reply.attachments.map((file) => file.id),
      })),
    });
  }
  record(
    "reviewer logs the takeovers",
    held.every(({ task }) => logs.includes(`task ${task.id} claimed (epoch 2`)),
    {
      log: logs
        .split("\n")
        .filter((line) => held.some(({ task }) => line.includes(`task ${task.id} `)))
        .map((line) => line.replace(/^.*\[board-worker\] /, "")),
    },
  );
  return evidence;
}
