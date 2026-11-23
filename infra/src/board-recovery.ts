import { createHash, randomBytes } from "node:crypto";
import { formatReviewTaskText, type ReviewRequest } from "@access-guild/contracts";
import {
  parseReviewReport,
  parseReviewResult,
  REVIEW_REPORT_SCHEMA,
  type ReviewReport,
} from "@access-guild/contracts/review-report";
import { type Board, BoardError, type ClaimedTask, type MessageView } from "@vercel/board";
import { fenced, recordsIn, wholeThread } from "./board-records.ts";
import type { SessionEvidence, SessionReference } from "./evidence.ts";

/** What the recovery scenarios need from the surrounding hosted acceptance run. */
export interface RecoveryContext {
  /** Your Vercel login on the team board, as observer. */
  operator: Board;
  /** The trusted producer profile of your principal. */
  producer: Board;
  channel: string;
  /** The actor the reviewer container writes as (`<principal>+<profile>`). */
  reviewerActor: string;
  request(label: string): ReviewRequest;
  /** Seconds to wait for the reviewer beyond lease expiry. */
  waitSeconds: number;
  /** Tasks the reviewer completed earlier in the run: a restart must leave them untouched. */
  completedEarlier: string[];
  record(name: string, pass: boolean, detail?: unknown): boolean;
  reviewerLogs(): string;
  sessions(): SessionReference[];
  sessionEvidence(sessionId: string): SessionEvidence[];
  /** SIGKILLs the reviewer container: no shutdown, no claim release. */
  killReviewer(): void;
  /** Starts the killed reviewer container again, on the same volumes, once it works Board. */
  startReviewer(): Promise<void>;
}

export interface RecoveryEvidence {
  tasks: {
    scenario: string;
    task: string;
    state: string | undefined;
    epoch: number | undefined;
    result: string | null | undefined;
    sessions: {
      sessionId: string;
      attempt: string | null;
      modelRuns: number;
      outcome: string | null;
    }[];
    thread: { id: string; by: string; createdAt: string; text: string; attachments: string[] }[];
  }[];
  restart: { killedAt: string; startedAt: string; logAfterRestart: string[] };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const settledStates = ["completed", "failed", "canceled", "blocked"];
const UNSETTLED = "failed without its settlement record, then reopened";

function admit(producer: Board, channel: string, request: ReviewRequest) {
  return producer.tasks.create(channel, {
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
}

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

/**
 * A reviewer process that crashed at some point of its attempt, played by the reviewer's own
 * actor exactly as the reviewer writes its records: it claims the task, records attempt 1 and,
 * depending on the scenario, an Eve session or a stored report, and is never heard from again.
 */
async function crashedProcess(
  handle: Board,
  task: MessageView,
  request: ReviewRequest,
  crash: {
    session?: string;
    report?: "valid" | "other-snapshot" | "after-lease";
    /** Fails the task on a spent budget without the record that ends the budget. */
    unsettled?: boolean;
  },
) {
  const claim = await claimShort(handle, task.id);
  const attemptId = `review-${task.id}-e${claim.epoch}-a1`;
  const binding = {
    taskId: task.id,
    attemptId,
    requestId: request.requestId,
    repository: { id: request.repository.id, fullName: request.repository.fullName },
    pullRequest: {
      number: request.pullRequest.number,
      headSha: request.pullRequest.head.sha,
      baseSha: request.pullRequest.base.sha,
    },
  };
  // A budget whose deadline already passed, for the stand-in that settles it.
  const started = Date.now() - (crash.unsettled ? 30 * 60_000 : 0);
  const now = new Date(started).toISOString();
  const deadlineAt = new Date(started + 20 * 60_000).toISOString();
  await handle.reply(task.id, {
    text: [
      `board-verify: stand-in for a reviewer process that crashes during attempt ${attemptId}.`,
      "",
      fenced("review-attempt", {
        ...binding,
        attempt: 1,
        startedAt: now,
        budgetStartedAt: now,
        deadlineAt,
        claimEpoch: claim.epoch,
        leaseUntil: claim.until,
      }),
    ].join("\n"),
    noSync: true,
  });
  if (crash.unsettled) {
    // As the reviewer settles a spent budget, but its review-settled record never lands.
    const reason = "review deadline of 20 minutes passed after 1 attempt(s); review INCOMPLETE";
    const { attemptId: _, ...target } = binding;
    const feedCursor = (await handle.poll({ channel: task.channel, re: task.id, last: 1 })).cursor;
    await handle.reply(task.id, {
      text: [
        `board-verify: stand-in INCOMPLETE evidence of ${attemptId}; the task is failed next, and the record ending its budget never lands.`,
        "",
        fenced("review-incomplete", {
          ...target,
          verdict: "INCOMPLETE",
          cause: "deadline",
          reason,
          budgetStartedAt: now,
          deadlineAt,
          attempts: [{ attemptId, attempt: 1, outcome: "interrupted", sessions: [] }],
          feedCursor,
        }),
      ].join("\n"),
      noSync: true,
    });
    await claim.fail(reason);
  }
  if (crash.session) {
    await handle.reply(task.id, {
      text: fenced("review-session", { attemptId, sessionId: crash.session }),
      noSync: true,
    });
  }
  if (crash.report) {
    const lease = await claim.renew(60);
    if (crash.report === "after-lease") {
      // A process stalled past its lease between renewing and storing.
      await sleep(Math.max(Date.parse(lease.until) - Date.now(), 0) + 3_000);
    }
    const report: ReviewReport = parseReviewReport({
      schema: REVIEW_REPORT_SCHEMA,
      binding:
        crash.report === "other-snapshot"
          ? {
              ...binding,
              pullRequest: { ...binding.pullRequest, headSha: randomBytes(20).toString("hex") },
            }
          : binding,
      verdict: "INCOMPLETE",
      confidence: { score: 1, rationale: "board-verify stand-in: no code was inspected." },
      explanation:
        "board-verify stand-in report of a reviewer process that crashed after storing it.",
      coverage: { standards: "not-performed", spec: "not-performed" },
      findings: [],
      limitations: ["board-verify stand-in: code was not inspected."],
      sessions: [],
    });
    const bytes = new TextEncoder().encode(`${JSON.stringify(report, null, 2)}\n`);
    const file = await handle.upload({
      data: bytes,
      name: "review-report.json",
      type: "application/json",
    });
    const stored = await handle.reply(task.id, {
      text: [
        `board-verify: stand-in report of attempt ${attemptId}, stored but never completed.`,
        "",
        fenced("review-report-stored", {
          attemptId,
          sha256: createHash("sha256").update(bytes).digest("hex"),
          claimEpoch: claim.epoch,
          leaseUntil: lease.until,
        }),
      ].join("\n"),
      attachments: [file],
      noSync: true,
    });
    if (crash.report !== "after-lease") {
      // As the reviewer does, the claim proves it still held the task after the report landed.
      const held = await claim.renew(60);
      await handle.reply(task.id, {
        text: fenced("review-report-confirmed", {
          attemptId,
          message: stored.id,
          claimEpoch: claim.epoch,
          leaseUntil: held.until,
        }),
        noSync: true,
      });
    }
  }
  return { claim, attemptId };
}

/**
 * Hosted recovery: interrupted review work on Vercel's board. Stand-ins of the reviewer's own
 * actor crash mid-attempt (after recording a session that no longer exists, after storing a
 * report, after storing one for another snapshot, or after storing one past their lease) and the
 * real reviewer container must reconcile each after the lease runs out. Then the real reviewer
 * is SIGKILLed mid-attempt, work is admitted while it is down, and the restarted reviewer must
 * find that work, resume the killed attempt's recorded Eve session rather than start another,
 * and leave completed tasks alone. Model-call evidence is the reviewer's local session evidence.
 */
export async function recoveryAcceptance(ctx: RecoveryContext): Promise<RecoveryEvidence> {
  const { operator, producer, channel, reviewerActor, record } = ctx;
  const evidence: RecoveryEvidence = {
    tasks: [],
    restart: { killedAt: "", startedAt: "", logAfterRestart: [] },
  };
  const [principal, profile] = reviewerActor.split("+");
  if (principal !== (await operator.me()).principal || !profile) {
    record("recovery scenarios run as the reviewer's own actor", false, { reviewerActor });
    return evidence;
  }
  const crashedAs = operator.as(profile);
  const sessionsBefore = new Set(ctx.sessions().map((s) => s.sessionId));
  const earlierReplies = new Map<string, number>();
  for (const id of ctx.completedEarlier) {
    earlierReplies.set(id, (await wholeThread(operator, id)).replies.length);
  }

  // Stand-in crashes, each holding its task until its short lease runs out.
  const missingSession = `wrun_boardverify_missing_${randomBytes(6).toString("hex")}`;
  const standIns: {
    scenario: string;
    task: MessageView;
    claim: ClaimedTask | null;
    attemptId: string | null;
    raced: string | null;
  }[] = [];
  for (const [scenario, crash] of [
    ["stored report, never completed", { report: "valid" }],
    ["stored report of another snapshot", { report: "other-snapshot" }],
    ["report stored after its lease ended", { report: "after-lease" }],
    ["recorded Eve session unavailable", { session: missingSession }],
    [UNSETTLED, { unsettled: true }],
  ] as const) {
    const request = ctx.request(`recovery-${scenario.split(" ").slice(0, 3).join("-")}`);
    const { task } = await admit(producer, channel, request);
    try {
      const { claim, attemptId } = await crashedProcess(crashedAs, task, request, crash);
      // A person reopens the failed task to have it reviewed again.
      if ("unsettled" in crash) await producer.tasks.reopen(task.id);
      standIns.push({ scenario, task, claim, attemptId, raced: null });
    } catch (error) {
      standIns.push({
        scenario,
        task,
        claim: null,
        attemptId: null,
        raced: error instanceof BoardError ? error.code : String(error),
      });
    }
  }
  record(
    "crashed stand-ins of the reviewer's actor held each recovery task first",
    standIns.every(({ claim }) => claim !== null),
    { standIns: standIns.map(({ scenario, task, raced }) => ({ scenario, task: task.id, raced })) },
  );

  // The real reviewer: killed mid-attempt, with work admitted while it is down.
  const killedTask = (await admit(producer, channel, ctx.request("recovery-killed"))).task;
  let killedSession: string | undefined;
  let killedAttempt: string | undefined;
  for (const deadline = Date.now() + ctx.waitSeconds * 1000; Date.now() < deadline; ) {
    const { replies } = await wholeThread(operator, killedTask.id);
    const reviewers = replies.filter((reply) => reply.by.actor === reviewerActor);
    const session = recordsIn(reviewers, "review-session")[0];
    if (session) {
      killedSession = String(session.sessionId);
      killedAttempt = String(session.attemptId);
      break;
    }
    await sleep(500);
  }
  ctx.killReviewer();
  evidence.restart.killedAt = new Date().toISOString();
  record(
    "reviewer killed mid-attempt after recording its Eve session on the task",
    !!killedSession,
    {
      task: killedTask.id,
      attemptId: killedAttempt,
      sessionId: killedSession,
    },
  );
  const offlineTask = (await admit(producer, channel, ctx.request("recovery-offline"))).task;
  await sleep(5_000);
  const whileDown = (await wholeThread(operator, offlineTask.id)).message.task;
  await ctx.startReviewer();
  evidence.restart.startedAt = new Date().toISOString();
  record("work admitted while the reviewer was down stayed ready", whileDown?.state === "ready", {
    task: offlineTask.id,
    state: whileDown?.state,
  });

  // Everything settles after the longest lease (the killed reviewer's, five minutes at most).
  const all = [...standIns.map(({ task }) => task), killedTask, offlineTask];
  const waitUntil = Date.now() + (300 + ctx.waitSeconds) * 1000;
  let threads = await Promise.all(all.map((task) => wholeThread(operator, task.id)));
  while (Date.now() < waitUntil) {
    threads = await Promise.all(all.map((task) => wholeThread(operator, task.id)));
    if (threads.every(({ message }) => settledStates.includes(message.task?.state ?? ""))) break;
    await sleep(5_000);
  }
  const newSessions = ctx.sessions().filter((s) => !sessionsBefore.has(s.sessionId));
  const sessionsOf = (taskId: string) =>
    newSessions
      .filter((s) => s.attempt?.startsWith(`review-${taskId}-`))
      .map((s) => ({
        sessionId: s.sessionId,
        attempt: s.attempt,
        outcome: s.outcome,
        modelRuns: ctx
          .sessionEvidence(s.sessionId)
          .flatMap(({ events }) => events)
          .filter((event) => event.type === "model.started").length,
      }));
  const byTask = new Map(threads.map((thread) => [thread.message.id, thread]));
  const view = (id: string) => {
    const thread = byTask.get(id) as (typeof threads)[number];
    const mine = thread.replies.filter((reply) => reply.by.actor === reviewerActor);
    let result: ReturnType<typeof parseReviewResult> | undefined;
    try {
      result = parseReviewResult(thread.message.task?.result ?? "");
    } catch {}
    return {
      thread,
      task: thread.message.task,
      result,
      mine: (kind: string) => recordsIn(mine, kind),
      sessions: sessionsOf(id),
    };
  };
  const keep = (scenario: string, id: string) => {
    const { thread, task, sessions } = view(id);
    evidence.tasks.push({
      scenario,
      task: id,
      state: task?.state,
      epoch: task?.epoch,
      result: task?.result,
      sessions,
      thread: thread.replies.map((reply) => ({
        id: reply.id,
        by: reply.by.actor,
        createdAt: reply.createdAt,
        text: reply.text,
        attachments: reply.attachments.map((file) => file.id),
      })),
    });
  };

  for (const { scenario, task, claim, attemptId } of standIns) {
    const v = view(task.id);
    const stored = v.mine("review-report-stored");
    const rejected = v.mine("review-report-rejected");
    const reconciled = v.mine("review-reconciled");
    const fresh = v.mine("review-attempt").filter((r) => r.attemptId !== attemptId);
    const freshSessions = v.sessions.filter((s) => s.attempt === v.result?.attemptId);
    if (scenario === "stored report, never completed") {
      record(
        "stored-report/completion gap: a new owner accepted the stored report with provenance and no model session",
        v.task?.state === "completed" &&
          (v.task.epoch ?? 0) >= 2 &&
          v.result?.attemptId === attemptId &&
          reconciled.length === 1 &&
          reconciled[0]?.storedUnderEpoch === 1 &&
          fresh.length === 0 &&
          v.sessions.length === 0,
        {
          task: task.id,
          state: v.task?.state,
          epoch: v.task?.epoch,
          resultAttempt: v.result?.attemptId,
          reconciled,
          storedRecords: stored.length,
          sessions: v.sessions,
        },
      );
      const completeAs = await claimLost(() => (claim as ClaimedTask).complete('{"stale":true}'));
      const after = (await wholeThread(operator, task.id)).message.task;
      record(
        "stored-report/completion gap: the crashed claim cannot complete the task afterwards",
        completeAs === "claim_lost" && after?.result === v.task?.result,
        { task: task.id, complete: completeAs },
      );
    } else if (scenario === UNSETTLED) {
      record(
        "settlement record missing: after a person reopened the failed task, the reviewer saw the reopen on the feed and reviewed it in a new execution budget",
        v.task?.state === "completed" &&
          (v.task.epoch ?? 0) >= 2 &&
          fresh.length === 1 &&
          fresh[0]?.attempt === 1 &&
          fresh[0]?.budgetStartedAt !== v.mine("review-attempt")[0]?.budgetStartedAt &&
          (fresh[0]?.previousBudget as { endedBy?: string } | undefined)?.endedBy ===
            "task.reopened" &&
          v.result?.attemptId === fresh[0]?.attemptId &&
          freshSessions.length === 1 &&
          v.mine("review-settled").length === 0,
        {
          task: task.id,
          state: v.task?.state,
          epoch: v.task?.epoch,
          freshAttempt: fresh[0],
          resultAttempt: v.result?.attemptId,
          sessions: v.sessions,
        },
      );
    } else if (scenario === "recorded Eve session unavailable") {
      const ended = v.mine("review-attempt-ended").find((r) => r.attemptId === attemptId);
      record(
        "unavailable Eve session: recovery tried to resume, then reviewed in a fresh attempt with a fresh session",
        v.task?.state === "completed" &&
          v.mine("review-attempt-resumed").some((r) => r.attemptId === attemptId) &&
          ended?.outcome === "unresumable" &&
          fresh.length === 1 &&
          fresh[0]?.attempt === 2 &&
          v.result?.attemptId === fresh[0]?.attemptId &&
          freshSessions.length === 1 &&
          !v.sessions.some((s) => s.sessionId === missingSession),
        {
          task: task.id,
          state: v.task?.state,
          ended,
          freshAttempt: fresh[0]?.attemptId,
          resultAttempt: v.result?.attemptId,
          sessions: v.sessions,
        },
      );
    } else {
      const why =
        scenario === "report stored after its lease ended"
          ? /stale owner/
          : /another task, attempt or PR snapshot/;
      record(
        `${scenario}: rejected as the task's result; a fresh attempt reviewed the task's own snapshot`,
        v.task?.state === "completed" &&
          rejected.length === 1 &&
          why.test(String(rejected[0]?.reason)) &&
          reconciled.length === 0 &&
          fresh.length === 1 &&
          v.result?.attemptId === fresh[0]?.attemptId &&
          freshSessions.length === 1,
        {
          task: task.id,
          state: v.task?.state,
          rejected,
          resultAttempt: v.result?.attemptId,
          sessions: v.sessions,
        },
      );
    }
    keep(scenario, task.id);
  }

  const logs = ctx.reviewerLogs().split("\n");
  const restartAt = logs.findLastIndex((line) => line.includes("[board-worker] Board identity"));
  const afterRestart = logs
    .slice(restartAt)
    .filter((line) => line.includes("[board-worker]"))
    .map((line) => line.replace(/^.*\[board-worker\] /, ""));
  evidence.restart.logAfterRestart = afterRestart;

  const offline = view(offlineTask.id);
  record(
    "work admitted while the reviewer was down was claimed and completed after restart",
    offline.task?.state === "completed" && offline.task.epoch === 1 && !!offline.result,
    { task: offlineTask.id, state: offline.task?.state, epoch: offline.task?.epoch },
  );
  record(
    "restarted reviewer resumed its event feed from the saved cursor",
    afterRestart.some((line) => line.startsWith("event feed resuming after cursor")),
  );
  const killed = view(killedTask.id);
  const resumed = killed.mine("review-attempt-resumed");
  record(
    "killed attempt: after its lease ran out, the restarted reviewer resumed the same attempt's recorded Eve session under a new claim, starting no new session",
    killed.task?.state === "completed" &&
      (killed.task.epoch ?? 0) >= 2 &&
      resumed.length === 1 &&
      resumed[0]?.attemptId === killedAttempt &&
      killed.result?.attemptId === killedAttempt &&
      killed.mine("review-attempt").length === 1 &&
      killed.sessions.length === 1 &&
      killed.sessions[0]?.sessionId === killedSession,
    {
      task: killedTask.id,
      state: killed.task?.state,
      epoch: killed.task?.epoch,
      resumed,
      resultAttempt: killed.result?.attemptId,
      sessions: killed.sessions,
    },
  );
  // One active task: each claim the restarted reviewer took ended before it took the next.
  const claimed = afterRestart.filter((line) => / claimed \(epoch /.test(line));
  const order = afterRestart.filter((line) =>
    / claimed \(epoch | completed with report | failed: /.test(line),
  );
  let open: string | null = null;
  let overlapping = false;
  for (const line of order) {
    const task = /^task (\S+) /.exec(line)?.[1] ?? "";
    if (/ claimed \(epoch /.test(line)) {
      if (open && open !== task) overlapping = true;
      open = task;
    } else if (task === open) open = null;
  }
  record(
    "after restart the reviewer held one review task at a time",
    claimed.length > 0 && !overlapping,
    {
      order,
    },
  );
  const touched: string[] = [];
  for (const [id, count] of earlierReplies) {
    if ((await wholeThread(operator, id)).replies.length !== count) touched.push(id);
  }
  record(
    "tasks completed before the restart were not reclaimed or re-reviewed",
    touched.length === 0,
    { completedEarlier: ctx.completedEarlier, touched },
  );
  keep("killed mid-attempt", killedTask.id);
  keep("admitted while down", offlineTask.id);
  return evidence;
}

async function claimLost(write: () => Promise<unknown>) {
  try {
    await write();
    return "accepted";
  } catch (error) {
    return error instanceof BoardError ? error.code : String(error);
  }
}
