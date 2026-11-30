import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  formatReviewTaskText,
  REVIEW_REQUEST_SCHEMA,
  type ReviewRequest,
} from "@access-guild/contracts";
import {
  parseReviewReport,
  parseReviewResult,
  type ReviewReport,
  type ReviewResult,
} from "@access-guild/contracts/review-report";
import { type Board, board, type MessageView } from "@vercel/board";
import { type OwnershipEvidence, ownershipAcceptance } from "./board-ownership.ts";
import { wholeThread } from "./board-records.ts";
import { type RecoveryEvidence, recoveryAcceptance } from "./board-recovery.ts";
import { compose, type DockerContext, execInReviewer, runningReviewerContainer } from "./docker.ts";
import { listSessions, type SessionReference, showSessions } from "./evidence.ts";
import { type BoardVerifyRepository, boardVerifyRepository } from "./review-acceptance.ts";
import { scanForSecrets } from "./secret-scan.ts";
import { BRIDGE_KEY_FILE, type ComposeSettings, SECRET_FILES } from "./state.ts";

export interface BoardAcceptanceOptions {
  /** Vercel team whose board holds the review channel, observed with your Vercel login. */
  team: string;
  /** A named team board instead of the default one. */
  boardName?: string;
  /** Profile for the misleading-name case; defaults to the bridge's `github-bridge`. */
  producerProfile?: string | undefined;
  /** Seconds the reviewer must stay idle with only untrusted work (covers a periodic scan). */
  idleSeconds: number;
  /** Seconds to wait for the trusted task's completion. */
  waitSeconds: number;
  evidenceDir?: string;
}

interface Check {
  name: string;
  status: "PASS" | "FAIL";
  detail?: unknown;
}

/** Hosted Board leases are capped at five minutes; allow clock skew between Board and host. */
const LEASE_CAP_MS = 5 * 60_000 + 15_000;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const hex = (bytes: number) => randomBytes(bytes).toString("hex");

const FIXTURES_MODULE = "/app/agents/reviewer/src/acceptance-review.ts";

/** Whether the reviewer logged stopping an attempt of `task` because its claim was lost. */
const stoppedByClaimLoss = (logs: string, task: string) =>
  logs
    .split("\n")
    .some((line) => line.includes(`task ${task} `) && line.includes("stopped (claim lost"));

/** A `board-verify` fixture as the reviewer stages it (`acceptance-fixtures.ts`). */
interface StagedFixture {
  requestId: string;
  bundle: string;
  repository: { id: number; fullName: string };
  pullRequest: { number: number; baseRef: string; baseSha: string; headSha: string };
}

/**
 * Review requests for `board-verify`'s tasks: each a PR of the run's fixture repository with its
 * own number, and the fixture the reviewer must have staged to review it. The bridge grants
 * repository access only to tasks it admitted, so the run stages each trusted task's fixture in
 * the reviewer, which reads that one `board-verify:` request from it with its real analysis.
 */
export function boardVerifyRequests(run: string, repo: BoardVerifyRepository) {
  const url = `https://github.com/${repo.repository.fullName}`;
  return (label: string, number: number): { request: ReviewRequest; staged: StagedFixture } => {
    const requestId = `board-verify:${run}:${label}`;
    const request: ReviewRequest = {
      schema: REVIEW_REQUEST_SCHEMA,
      requestId,
      trigger: { kind: "automatic" },
      source: {
        kind: "github-webhook",
        event: "pull_request",
        action: "opened",
        deliveryId: `board-verify-${run}-${label}`,
        installationId: 1,
        receivedAt: new Date().toISOString(),
      },
      repository: { ...repo.repository, url },
      pullRequest: {
        number,
        url: `${url}/pull/${number}`,
        head: { sha: repo.headSha, ref: `acceptance/${label}`, repositoryFullName: null },
        base: { sha: repo.baseSha, ref: "main" },
        fromFork: false,
        checkoutRef: `refs/pull/${number}/head`,
      },
      requirements: [],
    };
    return {
      request,
      staged: {
        requestId,
        bundle: repo.bundle(number),
        repository: repo.repository,
        pullRequest: { number, baseRef: "main", baseSha: repo.baseSha, headSha: repo.headSha },
      },
    };
  };
}

async function admit(producer: Board, channel: string, request: ReviewRequest) {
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
  return task;
}

/**
 * Hosted acceptance of the reviewer's Board lifecycle, with your Vercel login as producer and
 * observer. The deployed bridge's principal cannot be borrowed, so the trusted producer for the
 * run is a profile of your own principal (`BOARD_TRUSTED_PRODUCER=<principal>+<profile>`): the
 * run proves the reviewer's claim, report and completion semantics on Vercel's board, and that
 * it refuses tasks by other actors, outside the channel and referenced directly through the event
 * feed. Cross-principal trust (bridge project versus anyone else) needs the deployed bridge.
 */
export async function boardAcceptance(
  ctx: DockerContext,
  settings: ComposeSettings,
  options: BoardAcceptanceOptions,
): Promise<boolean> {
  const checks: Check[] = [];
  const record = (name: string, pass: boolean, detail?: unknown) => {
    checks.push({
      name,
      status: pass ? "PASS" : "FAIL",
      ...(detail === undefined ? {} : { detail }),
    });
    console.log(
      `${pass ? "PASS" : "FAIL"}  ${name}${detail === undefined ? "" : `  ${JSON.stringify(detail)}`}`,
    );
    return pass;
  };
  const { team, boardName } = options;
  const { BOARD_REVIEW_CHANNEL: channel, BOARD_TRUSTED_PRODUCER: trusted } = settings;
  if (!channel || !trusted) {
    throw new Error("The reviewer has no Board settings; run `pnpm factory board-setup` first.");
  }
  if (runningReviewerContainer(ctx) === "") {
    throw new Error("The reviewer is not running; run `pnpm factory up` first.");
  }
  const operator = board({
    team,
    ...(boardName ? { name: boardName, ensure: false } : {}),
  }).as(null);
  const me = await operator.me();
  const [trustedPrincipal, trustedProfile] = trusted.split("+");
  if (trustedPrincipal !== me.principal || !trustedProfile) {
    throw new Error(
      `board-verify produces the trusted task itself, so BOARD_TRUSTED_PRODUCER must be a profile of your principal for the run, such as ${me.principal}+acceptance-bridge (now ${trusted}). Rerun board-setup with that --producer, then restore the bridge principal afterwards.`,
    );
  }
  const producer = operator.as(trustedProfile);
  const misleading = options.producerProfile ?? "github-bridge";
  if (misleading.toLowerCase() === trustedProfile.toLowerCase()) {
    throw new Error("--producer-profile must differ from the trusted producer's profile.");
  }
  const secrets: Record<string, string> = {};
  for (const [label, file] of [
    ["proxy client key", SECRET_FILES.reviewerProxyKey],
    ["reviewer operator key", SECRET_FILES.reviewerEveKey],
    ["reviewer access key", BRIDGE_KEY_FILE],
  ] as const) {
    const value = readFileSync(join(settings.FACTORY_STATE_DIR, file), "utf8").trim();
    if (value) secrets[label] = value;
  }
  const reviewerLogs = () => compose(ctx, ["logs", "--no-color", "reviewer"]);
  const identity = [...reviewerLogs().matchAll(/\[board-worker\] Board identity (\S+);/g)].at(
    -1,
  )?.[1];
  if (
    !record("reviewer Board worker running with an accepted credential", !!identity, { identity })
  ) {
    return false;
  }
  const reviewerActor = identity as string;

  const run = `${new Date().toISOString().replace(/\D/g, "").slice(0, 14)}-${hex(3)}`;
  const number = Number.parseInt(hex(3), 16) + 1;
  const repo = boardVerifyRepository();
  const requests = boardVerifyRequests(run, repo);
  const fixtures = (change: { stage: StagedFixture[] } | { clear: true }) =>
    execInReviewer<unknown>(
      ctx,
      `import { boardVerifyFixtures } from "${FIXTURES_MODULE}";
console.log(JSON.stringify(await boardVerifyFixtures(${JSON.stringify(change)})));`,
    );
  /** Work the reviewer must refuse: nothing is staged, it is never reviewed. */
  const untrustedRequest = (label: string, n: number) => requests(label, n).request;
  /** A trusted task's request, its fixture staged in the reviewer first. */
  const trustedRequest = (label: string, n: number) => {
    const { request, staged } = requests(label, n);
    fixtures({ stage: [staged] });
    return request;
  };
  const sessionsBefore = new Set(listSessions(ctx).map((session) => session.sessionId));
  const untrusted: { name: string; task: MessageView }[] = [];
  const cleanup: MessageView[] = [];
  let ownership: OwnershipEvidence | null = null;
  let recovery: RecoveryEvidence | null = null;
  try {
    // Work the reviewer must refuse, all valid review requests with the bridge's labels.
    untrusted.push({
      name: "another actor (your principal without the trusted profile)",
      task: await admit(operator, channel, untrustedRequest("principal", number)),
    });
    untrusted.push({
      name: `misleading profile name ${misleading}`,
      task: await admit(operator.as(misleading), channel, untrustedRequest("profile", number + 1)),
    });
    untrusted.push({
      name: "trusted producer outside the review channel",
      task: await admit(producer, `${channel}-elsewhere`, untrustedRequest("channel", number + 2)),
    });
    cleanup.push(...untrusted.map(({ task }) => task));
    console.log(`Waiting ${options.idleSeconds}s with only untrusted work on Board…`);
    await sleep(options.idleSeconds * 1000);
    for (const { name, task } of untrusted) {
      const { message, replies } = await wholeThread(operator, task.id);
      const touched = replies.some((reply) => reply.by.actor === reviewerActor);
      record(
        `reviewer leaves ${name} unclaimed and unanswered`,
        message.task?.state === "ready" && message.task.epoch === 0 && !touched,
        { task: task.id, state: message.task?.state, epoch: message.task?.epoch, touched },
      );
    }
    const idleSessions = listSessions(ctx).filter((s) => !sessionsBefore.has(s.sessionId));
    record(
      "no model sessions while idle or offered only untrusted work",
      idleSessions.length === 0,
      {
        newSessions: idleSessions.map((s) => s.sessionId),
        idleSeconds: options.idleSeconds,
      },
    );
    const logs = reviewerLogs();
    record(
      "untrusted tasks in the review channel were examined and denied by the reviewer",
      untrusted.slice(0, 2).every(({ task }) => logs.includes(`task ${task.id} denied:`)),
      { denied: untrusted.slice(0, 2).map(({ task }) => task.id) },
    );

    // A trusted task: claimed, reviewed in a fresh session and completed with an accepted report.
    const request = trustedRequest("trusted", number + 3);
    const created = await admit(producer, channel, request);
    const admittedAt = Date.now();
    console.log(`Trusted task ${created.id} admitted; waiting up to ${options.waitSeconds}s…`);
    let task: MessageView | undefined;
    for (const deadline = Date.now() + options.waitSeconds * 1000; Date.now() < deadline; ) {
      task = (await wholeThread(operator, created.id)).message;
      if (task.task && !["ready", "claimed"].includes(task.task.state)) break;
      await sleep(3000);
    }
    if (
      !record("trusted task completed", task?.task?.state === "completed", {
        task: created.id,
        state: task?.task?.state,
        reason: task?.task?.reason,
      })
    ) {
      cleanup.push(created);
      return finish();
    }
    const { replies } = await wholeThread(operator, created.id);
    let result: ReviewResult | undefined;
    try {
      result = parseReviewResult(task?.task?.result ?? "");
    } catch {}
    record("completion result names an accepted report", !!result, { result: task?.task?.result });
    if (!result) return finish();
    const attempt = replies.find(
      (reply) => reply.by.actor === reviewerActor && reply.text.includes("```review-attempt"),
    );
    const reportReply = replies.find((reply) => reply.id === result?.report.message);
    record(
      "attempt recorded on the task by the reviewer before its report",
      !!attempt &&
        !!reportReply &&
        replies.indexOf(attempt) < replies.indexOf(reportReply) &&
        attempt.text.includes(result.attemptId) &&
        attempt.text.includes(request.pullRequest.head.sha),
      { attempt: attempt?.id, report: reportReply?.id, attemptId: result.attemptId },
    );
    const leaseUntil = attempt?.text.match(/"leaseUntil": "([^"]+)"/)?.[1];
    const granted =
      leaseUntil && attempt ? Date.parse(leaseUntil) - Date.parse(attempt.createdAt) : NaN;
    record(
      "granted lease within the hosted five-minute cap",
      granted > 0 && granted <= LEASE_CAP_MS,
      {
        leaseUntil,
        grantedMs: granted,
      },
    );
    record(
      "report stored by the reviewer with a readable summary and the report attachment",
      reportReply?.by.actor === reviewerActor &&
        reportReply.attachments.some((file) => file.id === result?.report.attachment) &&
        reportReply.text.includes(result.verdict),
      { reply: reportReply?.id, by: reportReply?.by.actor },
    );
    const bytes = new Uint8Array(
      await (await operator.download(result.report.attachment)).arrayBuffer(),
    );
    const digest = createHash("sha256").update(bytes).digest("hex");
    let report: ReviewReport | undefined;
    try {
      report = parseReviewReport(JSON.parse(new TextDecoder().decode(bytes)));
    } catch {}
    record(
      "accepted report is contract-valid, matches its digest and is bound to the task and snapshot",
      !!report &&
        digest === result.report.sha256 &&
        report.binding.taskId === created.id &&
        report.binding.attemptId === result.attemptId &&
        report.binding.requestId === request.requestId &&
        report.binding.pullRequest.headSha === request.pullRequest.head.sha,
      {
        digestMatches: digest === result.report.sha256,
        verdict: report?.verdict,
        binding: report?.binding,
      },
    );
    record(
      "report is the real review analysis of the staged fixture's pinned snapshot",
      report?.coverage.standards === "performed" &&
        (report.inspection?.files.includes("src/refunds.ts") ?? false) &&
        report.sessions.length > 0,
      {
        coverage: report?.coverage,
        inspected: report?.inspection?.files,
        gaps: report?.inspection?.gaps,
        findings: report?.findings.map((finding) => `${finding.severity}: ${finding.title}`),
      },
    );
    const sessions = listSessions(ctx);
    const attemptSessions = sessions.filter((s) => s.attempt === result?.attemptId);
    const fresh = attemptSessions.every(
      (s) => !sessionsBefore.has(s.sessionId) && Date.parse(s.startedAt) >= admittedAt - 5_000,
    );
    record(
      "a fresh Eve session tagged with the attempt ran real inference after the claim",
      attemptSessions.length > 0 &&
        fresh &&
        report?.sessions.every((id) => attemptSessions.some((s) => s.sessionId === id)) === true &&
        attemptSessions.every((s) => s.outcome === "completed" && s.models.length > 0),
      {
        sessions: attemptSessions.map(({ sessionId, startedAt, outcome, models }) => ({
          sessionId,
          startedAt,
          outcome,
          models,
        })),
      },
    );
    const unrelated = sessions.filter(
      (s) => !sessionsBefore.has(s.sessionId) && s.attempt !== result?.attemptId,
    );
    record("no other model sessions during the run", unrelated.length === 0, {
      unrelated: unrelated.map((s) => s.sessionId),
    });
    const logsAfter = reviewerLogs();
    record(
      "reviewer logs the claim, a lease renewal before storing the report and the completion, without claim loss",
      logsAfter.includes(`task ${created.id} claimed`) &&
        logsAfter.includes(`task ${created.id} lease renewed before storing the report`) &&
        logsAfter.includes(`task ${created.id} completed with report ${result.report.message}`) &&
        !stoppedByClaimLoss(logsAfter, created.id),
    );
    const written = [
      task?.task?.result ?? "",
      ...replies.map((reply) => reply.text),
      new TextDecoder().decode(bytes),
    ];
    const leaked = await scanForSecrets(
      (async function* () {
        yield Buffer.from(`${written.join("\n")}\n${logsAfter}`);
      })(),
      secrets,
    );
    record("task thread, report and reviewer logs carry no credentials", leaked.length === 0, {
      leaked,
    });

    // Claim loss while reasoning: the producer cancels a trusted task (as supersession does) as
    // soon as its attempt starts. The stale owner must store no report and cannot complete it.
    const lossTask = await admit(producer, channel, trustedRequest("claim-loss", number + 4));
    let canceledDuringAttempt = false;
    for (const deadline = Date.now() + options.waitSeconds * 1000; Date.now() < deadline; ) {
      const { message, replies: so } = await wholeThread(operator, lossTask.id);
      if (message.task?.state === "completed") break;
      if (so.some((reply) => reply.by.actor === reviewerActor)) {
        await operator.tasks.cancel(lossTask.id, "board-verify: superseded while reviewing");
        canceledDuringAttempt = true;
        break;
      }
      await sleep(250);
    }
    let lossLogged = false;
    for (const deadline = Date.now() + 120_000; canceledDuringAttempt && Date.now() < deadline; ) {
      lossLogged = stoppedByClaimLoss(reviewerLogs(), lossTask.id);
      if (lossLogged) break;
      await sleep(2000);
    }
    const loss = await wholeThread(operator, lossTask.id);
    const lossLogs = reviewerLogs();
    record(
      "claim lost during the attempt: the stale owner stored no report and did not complete the task",
      canceledDuringAttempt &&
        lossLogged &&
        loss.message.task?.state === "canceled" &&
        loss.message.task.result === null &&
        !loss.replies.some((reply) => reply.attachments.length > 0) &&
        !lossLogs.includes(`task ${lossTask.id} completed`),
      {
        task: lossTask.id,
        canceledDuringAttempt,
        hint: canceledDuringAttempt ? undefined : "the review finished before the cancel; rerun",
        state: loss.message.task?.state,
        reviewerLog: lossLogs
          .split("\n")
          .filter((line) => line.includes(lossTask.id))
          .map((line) => line.replace(/^.*\[board-worker\] /, "")),
      },
    );
    // Ownership and bounds across processes: competing claims, expiry, takeover, stale owners.
    let ordinal = 4;
    ownership = await ownershipAcceptance({
      operator,
      producer,
      channel,
      reviewerActor,
      request: (label) => {
        ordinal += 1;
        return trustedRequest(label, number + ordinal);
      },
      waitSeconds: options.waitSeconds,
      record,
      reviewerLogs,
      sessions: () => listSessions(ctx),
    });
    // Recovery of interrupted work: crashes at each step of an attempt, and a real kill/restart.
    recovery = await recoveryAcceptance({
      operator,
      producer,
      channel,
      reviewerActor,
      request: (label) => {
        ordinal += 1;
        return trustedRequest(label, number + ordinal);
      },
      waitSeconds: options.waitSeconds,
      completedEarlier: [created.id],
      record,
      reviewerLogs,
      sessions: () => listSessions(ctx),
      sessionEvidence: (sessionId) => showSessions(ctx, sessionId),
      killReviewer: () => compose(ctx, ["kill", "reviewer"]),
      startReviewer: async () => {
        const started = reviewerLogs().split("Board identity").length;
        compose(ctx, ["start", "reviewer"]);
        for (const deadline = Date.now() + 180_000; Date.now() < deadline; ) {
          if (reviewerLogs().split("Board identity").length > started) return;
          await sleep(2_000);
        }
        throw new Error("the restarted reviewer did not reach Board within 180s");
      },
    });
    return finish({ task: created.id, request, result, report, replies, attemptSessions });
  } finally {
    for (const task of cleanup) {
      await operator.tasks.cancel(task.id, "board-verify acceptance task").catch(() => {});
    }
    try {
      fixtures({ clear: true });
    } catch {
      console.log("Staged fixtures were not cleared; the next board-verify run clears them.");
    }
    repo.dispose();
  }

  async function finish(evidence?: {
    task: string;
    request: ReviewRequest;
    result: ReviewResult;
    report: ReviewReport | undefined;
    replies: MessageView[];
    attemptSessions: SessionReference[];
  }): Promise<boolean> {
    const passed = checks.every((check) => check.status === "PASS");
    if (options.evidenceDir) {
      const files: [string, string][] = [
        [
          "acceptance.json",
          `${JSON.stringify(
            {
              generatedAt: new Date().toISOString(),
              board: { team, name: boardName ?? null, channel, trustedProducer: trusted },
              reviewer: reviewerActor,
              run,
              untrusted: untrusted.map(({ name, task }) => ({
                name,
                task: task.id,
                channel: task.channel,
              })),
              trusted: evidence
                ? {
                    task: evidence.task,
                    requestId: evidence.request.requestId,
                    result: evidence.result,
                    thread: evidence.replies.map((reply) => ({
                      id: reply.id,
                      by: reply.by.actor,
                      createdAt: reply.createdAt,
                      text: reply.text,
                      attachments: reply.attachments.map((file) => file.id),
                    })),
                  }
                : null,
              ownership,
              recovery,
              checks,
            },
            null,
            2,
          )}\n`,
        ],
      ];
      if (evidence?.report)
        files.push(["review-report.json", `${JSON.stringify(evidence.report, null, 2)}\n`]);
      for (const session of evidence?.attemptSessions ?? []) {
        files.push([
          `diagnostics-${session.sessionId}.json`,
          `${JSON.stringify(showSessions(ctx, session.sessionId), null, 2)}\n`,
        ]);
      }
      const leaked = await scanForSecrets(
        (async function* () {
          for (const [, contents] of files) yield Buffer.from(`${contents}\0`);
        })(),
        secrets,
      );
      if (leaked.length > 0) {
        console.log("FAIL  evidence would carry credentials; not written");
        return false;
      }
      mkdirSync(options.evidenceDir, { recursive: true });
      for (const [name, contents] of files)
        writeFileSync(join(options.evidenceDir, name), contents);
      console.log(`Evidence written to ${options.evidenceDir}`);
    }
    console.log(passed ? "Overall: PASS" : "Overall: FAIL");
    return passed;
  }
}
