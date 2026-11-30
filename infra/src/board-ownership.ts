import { parseReviewTaskText, type ReviewRequest } from "@access-guild/contracts";
import { parseReviewResult } from "@access-guild/contracts/review-report";
import { type Board, BoardError, type MessageView } from "@vercel/board";
import type { BoardVerifyTiming } from "./board-acceptance.ts";
import type { GatewayClaim, ReviewerGateway } from "./board-gateway-client.ts";
import { fenced, recordsIn, wholeThread } from "./board-records.ts";
import type { SessionReference } from "./evidence.ts";

/** What the ownership scenarios need from the surrounding hosted acceptance run. */
export interface OwnershipContext {
  /** Your Vercel login on the team board, as observer. */
  operator: Board;
  /** The bridge's Board gateway with the reviewer access key: the reviewer's own actor. */
  gateway: ReviewerGateway;
  channel: string;
  /** The actor the reviewer writes as through the gateway (`<bridge principal>+reviewer`). */
  reviewerActor: string;
  /** Has the bridge admit a trusted review task for this run, its fixture staged. */
  admit(label: string): Promise<MessageView>;
  /** Seconds to wait for the reviewer after a lease has run out. */
  waitSeconds: number;
  timing: BoardVerifyTiming;
  record(name: string, pass: boolean, detail?: unknown): boolean;
  reviewerLogs(): string;
  sessions(): SessionReference[];
  /** Stops the reviewer gracefully, so stand-ins can take claims it would otherwise win. */
  stopReviewer(): void | Promise<void>;
  /** Starts the reviewer again and returns once it works Board. */
  startReviewer(): Promise<void>;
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
    fenced("review-attempt", record),
  ].join("\n");
}

/** Claims a task as the reviewer's own actor with the shortest lease the board grants. */
export async function claimShort(
  gateway: ReviewerGateway,
  id: string,
  leases: number[],
): Promise<GatewayClaim> {
  let last: unknown;
  for (const lease of leases) {
    try {
      return await gateway.claim(id, { lease });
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
 * Hosted ownership and bounds: another process of the reviewer's own actor (this run, through
 * the Board gateway with the reviewer access key) holds trusted tasks, as a reviewer process that
 * crashed mid-attempt would, then lets their short leases run out. The reviewer is stopped while
 * the stand-ins claim, since its claim-and-wait would otherwise take each new task first. The
 * real reviewer must take each over only after expiry, continue the recorded attempt count and
 * execution budget instead of resetting them, fail a task whose retries or deadline are spent
 * with INCOMPLETE evidence and no model session, and the stale claim must be refused when it
 * tries to settle the task afterwards. Lease and fencing semantics are the board's own.
 */
export async function ownershipAcceptance(ctx: OwnershipContext): Promise<OwnershipEvidence> {
  const { operator, gateway, reviewerActor, record, timing } = ctx;
  const evidence: OwnershipEvidence = { leaseSeconds: 0, tasks: [] };
  const crashed = gateway;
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
    claim: GatewayClaim | null;
    raced: string | null;
    budgetStartedAt: string;
  }[] = [];
  // The reviewer stops first; its last claim-and-wait ends within the gateway's cap.
  await ctx.stopReviewer();
  await sleep(timing.claimWaitMs);
  for (const { scenario, label, crashedAttempts, budgetStartedAt } of scenarios) {
    const task = await ctx.admit(`ownership-${label}`);
    const request = parseReviewTaskText(task.text);
    let claim: GatewayClaim | null = null;
    let raced: string | null = null;
    try {
      claim = await claimShort(crashed, task.id, timing.shortLeases);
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
  await ctx.startReviewer();
  // The stand-ins renew, so the reviewer meets every task held whatever its start took.
  const renewed = await Promise.all(
    held.map(({ claim }) =>
      claim
        ?.renew(timing.shortLeases[0])
        .then(({ until }) => until)
        .catch(() => null),
    ),
  );
  evidence.leaseSeconds = Math.max(
    0,
    ...renewed.map((until) => (until ? Math.round((Date.parse(until) - Date.now()) / 1000) : 0)),
  );

  const owners = held.map(({ scenario, task, claim, raced }, index) => ({
    scenario,
    task: task.id,
    standIn: claim ? { epoch: claim.epoch, until: renewed[index] ?? null } : { refused: raced },
  }));
  if (
    !record(
      "stand-ins of the reviewer's actor held every scenario's task through the gateway",
      held.every(({ claim }, index) => claim !== null && !!renewed[index]),
      { owners },
    )
  ) {
    return evidence;
  }

  // While the stand-ins hold, the reviewer must not work the tasks.
  await sleep(timing.holdMs);
  const during = await Promise.all(held.map(({ task }) => wholeThread(operator, task.id)));
  record(
    "the reviewer starts no attempt on a task another process holds",
    during.every(
      ({ message, replies }) =>
        message.task?.state === "claimed" &&
        message.task.epoch === 1 &&
        !recordsIn(replies, "review-attempt").some((r) => r.claimEpoch !== 1),
    ),
    { states: during.map(({ message }) => [message.id, message.task?.state, message.task?.epoch]) },
  );

  const settledStates = ["completed", "failed", "canceled", "blocked"];
  const waitUntil = Date.now() + (evidence.leaseSeconds + ctx.waitSeconds) * 1000;
  let threads = during;
  while (Date.now() < waitUntil) {
    threads = await Promise.all(held.map(({ task }) => wholeThread(operator, task.id)));
    if (threads.every(({ message }) => settledStates.includes(message.task?.state ?? ""))) break;
    await sleep(timing.pollMs);
  }
  const logs = ctx.reviewerLogs();
  const newSessions = ctx.sessions().filter((s) => !sessionsBefore.has(s.sessionId));

  for (const [index, { scenario, task, claim, budgetStartedAt }] of held.entries()) {
    const { message, replies } = threads[index] as (typeof threads)[number];
    const state = message.task;
    const reviewers = replies.filter((reply) => reply.by.actor === reviewerActor);
    const reviewerRecords = recordsIn(reviewers, "review-attempt").filter(
      (r) => r.claimEpoch !== 1,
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
      const incomplete = recordsIn(reviewers, "review-incomplete")[0];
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
      (claim as GatewayClaim).complete('{"stale":"board-verify"}'),
    );
    const failAs = await claimLost(() => (claim as GatewayClaim).fail("board-verify stale owner"));
    const after = (await wholeThread(operator, task.id)).message.task;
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
