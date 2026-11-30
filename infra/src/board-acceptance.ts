import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  formatReviewTaskText,
  parseReviewTaskText,
  type ReviewRequest,
} from "@access-guild/contracts";
import {
  parseReviewReport,
  parseReviewResult,
  type ReviewReport,
  type ReviewResult,
} from "@access-guild/contracts/review-report";
import type { Board, MessageView } from "@vercel/board";
import { type ReviewerGateway, reviewerGateway } from "./board-gateway-client.ts";
import { type OwnershipEvidence, ownershipAcceptance } from "./board-ownership.ts";
import { wholeThread } from "./board-records.ts";
import { type RecoveryEvidence, recoveryAcceptance } from "./board-recovery.ts";
import { compose, type DockerContext, execInReviewer, runningReviewerContainer } from "./docker.ts";
import {
  listSessions,
  type SessionEvidence,
  type SessionReference,
  showSessions,
} from "./evidence.ts";
import { type BoardVerifyRepository, boardVerifyRepository } from "./review-acceptance.ts";
import { scanForSecrets } from "./secret-scan.ts";

export interface BoardAcceptanceOptions {
  /** The deployed bridge's origin (`GITHUB_BRIDGE_URL`): its webhook and its Board gateway. */
  bridgeUrl: string;
  /** Operator-held copy of the App's webhook secret, used only to sign acceptance deliveries. */
  webhookSecret: string;
  /** The reviewer access key: the reviewer's own, to act as the reviewer through the gateway. */
  reviewerKey: string;
  channel: string;
  /** The bridge producer actor the reviewer trusts (`BOARD_TRUSTED_PRODUCER`). */
  trustedProducer: string;
  /** Enabled acceptance repository and its open PR between the fixture's branches. */
  repository: string;
  pr: number;
  /**
   * The GitHub account named as the author of the run's synthetic `@reviewer review` comments:
   * one with write access to the repository, or on the bridge's automation allowlist.
   */
  requester: { login: string; id: number };
  /** Seconds the reviewer must stay idle with only untrusted work on Board. */
  idleSeconds: number;
  /** Seconds to wait for each trusted task's completion. */
  waitSeconds: number;
  evidenceDir?: string | undefined;
}

/** The reviewer as an acceptance run observes and controls it: the container, or a rehearsal. */
export interface BoardVerifyReviewer {
  running(): boolean;
  /** Everything the reviewer logged, across restarts. */
  logs(): string;
  sessions(): SessionReference[];
  sessionEvidence(sessionId: string): SessionEvidence[];
  /** Stages fixtures in the reviewer's workspace, keyed by the bridge's request id. */
  stage(fixtures: StagedFixture[]): void | Promise<void>;
  clearFixtures(): void | Promise<void>;
  /** SIGKILL: no shutdown, no claim release. */
  kill(): void | Promise<void>;
  /** A graceful stop, as `docker compose stop` does. */
  stop(): void | Promise<void>;
  /** Starts the stopped or killed reviewer again on the same workspace and evidence. */
  start(): void | Promise<void>;
}

/** How long a run waits for things; the hosted defaults suit Vercel's board and a real model. */
export interface BoardVerifyTiming {
  /** Between reads of Board while waiting for the reviewer. */
  pollMs: number;
  /** How long held work is watched to see the reviewer leave it alone. */
  holdMs: number;
  /** Leases a stand-in asks for, shortest first (Board may refuse the shorter ones). */
  shortLeases: number[];
  /** The longest lease the reviewer holds, which a killed reviewer's claim runs out after. */
  reviewerLeaseSeconds: number;
  /** Clock skew allowed between Board and this host. */
  skewMs: number;
  /** How long a started reviewer may take to reach Board. */
  startMs: number;
  /** How long a stopped reviewer's last claim-and-wait may still hold at the gateway. */
  claimWaitMs: number;
}

const HOSTED_TIMING: BoardVerifyTiming = {
  pollMs: 3_000,
  holdMs: 10_000,
  shortLeases: [30, 60],
  reviewerLeaseSeconds: 300,
  skewMs: 15_000,
  startMs: 180_000,
  claimWaitMs: 30_000,
};

export interface BoardAcceptanceDependencies {
  /** Your Vercel login on the team board: observes, and cancels or reopens as a person would. */
  operator: Board;
  reviewer: BoardVerifyReviewer;
  /** Values that must never appear in what the run reads or writes, by label. */
  secrets: Record<string, string>;
  fetch?: typeof fetch;
  timing?: Partial<BoardVerifyTiming>;
}

interface Check {
  name: string;
  status: "PASS" | "FAIL";
  detail?: unknown;
}

/** A fixture as the reviewer stages it (`agents/reviewer/src/acceptance-fixtures.ts`). */
export interface StagedFixture {
  requestId: string;
  bundle: string;
  repository: { id: number; fullName: string };
  pullRequest: { number: number; baseRef: string; baseSha: string; headSha: string };
}

/**
 * The fixture serving the bridge's `request`, keyed by its request id, or null when the PR is
 * not at the fixture's commits (the reviewer would never serve it from the fixture).
 */
export function stagedFixtureFor(
  request: ReviewRequest,
  repo: BoardVerifyRepository,
): StagedFixture | null {
  const { repository, pullRequest } = request;
  if (pullRequest.base.sha !== repo.baseSha || pullRequest.head.sha !== repo.headSha) return null;
  return {
    requestId: request.requestId,
    bundle: repo.bundle(pullRequest.number, pullRequest.base.ref),
    repository: { id: repository.id, fullName: repository.fullName },
    pullRequest: {
      number: pullRequest.number,
      baseRef: pullRequest.base.ref,
      baseSha: pullRequest.base.sha,
      headSha: pullRequest.head.sha,
    },
  };
}

/** The bridge's request id for a manual review of `pr` asked for in comment `commentId`. */
const manualRequestId = (repositoryId: number, pr: number, commentId: number) =>
  `github:${repositoryId}:pr:${pr}:manual:${commentId}`;

/** Hosted Board leases are capped at five minutes; allow clock skew between Board and host. */
const LEASE_CAP_MS = 5 * 60_000 + 15_000;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const hex = (bytes: number) => randomBytes(bytes).toString("hex");

/** Whether the reviewer logged stopping an attempt of `task` because its claim was lost. */
const stoppedByClaimLoss = (logs: string, task: string) =>
  logs
    .split("\n")
    .some((line) => line.includes(`task ${task} `) && line.includes("stopped (claim lost"));

const identities = (logs: string) => [
  ...logs.matchAll(/\[board-worker\] Board identity (\S+) through the Board gateway;/g),
];

/**
 * Hosted acceptance of the reviewer's Board lifecycle through the deployed bridge. Every trusted
 * task is admitted by the bridge itself, from a signed synthetic `@reviewer review` delivery for
 * the acceptance PR, so it carries the bridge producer actor the reviewer trusts; the reviewer
 * reviews it from the fixture staged under the bridge's request id. The run acts as the reviewer
 * only through the Board gateway, with the reviewer access key, to prove the gateway's refusals
 * and to stand in for crashed reviewer processes. Your Vercel login observes, and cancels and
 * reopens tasks as a person would.
 */
export async function boardAcceptance(
  options: BoardAcceptanceOptions,
  deps: BoardAcceptanceDependencies,
): Promise<boolean> {
  const timing = { ...HOSTED_TIMING, ...deps.timing };
  const doFetch = deps.fetch ?? fetch;
  const { operator, reviewer, secrets } = deps;
  const { channel } = options;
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
  const origin = new URL(options.bridgeUrl).origin;
  const webhookUrl = `${origin}/api/github/webhook`;
  const gateway: ReviewerGateway = reviewerGateway(
    `${origin}/api/board-gateway`,
    options.reviewerKey,
    doFetch,
  );
  if (!reviewer.running()) {
    throw new Error("The reviewer is not running; run `pnpm factory up` first.");
  }
  const run = `${new Date().toISOString().replace(/\D/g, "").slice(0, 14)}-${hex(3)}`;
  const repo = boardVerifyRepository();
  const untrusted: { name: string; task: MessageView }[] = [];
  const refusals: { name: string; status: number | null; code: string | null }[] = [];
  const admitted: MessageView[] = [];
  let elsewhere: MessageView | undefined;
  let reviewerActor = "";
  let ownership: OwnershipEvidence | null = null;
  let recovery: RecoveryEvidence | null = null;
  try {
    const identity = identities(reviewer.logs()).at(-1)?.[1];
    let me: { actor: string } | undefined;
    try {
      me = await gateway.me();
    } catch {}
    const [bridgePrincipal] = options.trustedProducer.split("+");
    if (
      !record(
        "reviewer works Board through the bridge's gateway as <bridge principal>+reviewer",
        !!identity && identity === me?.actor && identity === `${bridgePrincipal}+reviewer`,
        { identity, gateway: me?.actor ?? null, trustedProducer: options.trustedProducer },
      )
    ) {
      return await finish();
    }
    reviewerActor = identity as string;

    // The acceptance PR, as the bridge admitted it: the fixture's commits, and no review work
    // waiting that the reviewer would take up during the run.
    const prTasks = (
      await operator.tasks.list({
        channel,
        state: "all",
        label: { kind: "review", repository: options.repository, pr: String(options.pr) },
      })
    ).tasks;
    const automatic = prTasks.find(
      (summary) =>
        summary.message.labels?.trigger === "automatic" &&
        summary.message.task?.owner === bridgePrincipal,
    );
    let template: ReviewRequest | undefined;
    try {
      template = automatic ? parseReviewTaskText(automatic.message.text) : undefined;
    } catch {}
    const fixtureMatches = !!template && stagedFixtureFor(template, repo) !== null;
    if (
      !record(
        "the acceptance PR was admitted by the bridge at the fixture's commits",
        fixtureMatches,
        {
          repository: options.repository,
          pr: options.pr,
          task: automatic?.message.id ?? null,
          head: template?.pullRequest.head.sha ?? null,
          fixtureHead: repo.headSha,
          hint: fixtureMatches
            ? undefined
            : "Push the fixture (`pnpm factory board-verify --fixture-repository DIR`) and open the PR from its branches after installing the App.",
        },
      ) ||
      !template
    ) {
      return await finish();
    }
    const pending = (
      await operator.tasks.list({ channel, state: "all", label: { kind: "review" } })
    ).tasks.filter((summary) => ["ready", "claimed"].includes(summary.message.task?.state ?? ""));
    if (
      !record("no other review work is waiting for the reviewer", pending.length === 0, {
        waiting: pending.map((summary) => summary.message.id),
        hint:
          pending.length === 0
            ? undefined
            : "Let the reviewer finish them first: they would add model sessions to the run.",
      })
    ) {
      return await finish();
    }
    const request = template;

    // Trusted tasks: the bridge admits each from a signed synthetic `@reviewer review` comment
    // delivery, after its fixture is staged under the request id the bridge will give it.
    let commentId = 9_300_000_000 + Number.parseInt(hex(3), 16) * 100;
    const admit = async (label: string): Promise<{ task: MessageView; request: ReviewRequest }> => {
      commentId += 1;
      const requestId = manualRequestId(
        request.repository.id,
        request.pullRequest.number,
        commentId,
      );
      const fixture = stagedFixtureFor({ ...request, requestId }, repo) as StagedFixture;
      await reviewer.stage([fixture]);
      const body = JSON.stringify({
        action: "created",
        issue: {
          number: request.pullRequest.number,
          pull_request: { url: request.pullRequest.url },
        },
        comment: {
          id: commentId,
          html_url: `${request.pullRequest.url}#issuecomment-${commentId}`,
          body: `@reviewer review\n\nboard-verify ${run}: ${label}`,
          user: options.requester,
          performed_via_github_app: null,
        },
        repository: {
          id: request.repository.id,
          full_name: request.repository.fullName,
          html_url: request.repository.url,
        },
        installation: { id: request.source.installationId },
      });
      const response = await doFetch(webhookUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-github-event": "issue_comment",
          "x-github-delivery": `acceptance-${randomUUID()}`,
          "x-hub-signature-256": `sha256=${createHmac("sha256", options.webhookSecret).update(body).digest("hex")}`,
        },
        body,
      });
      const json = (await response.json().catch(() => ({}))) as Record<string, unknown>;
      if (
        response.status !== 202 ||
        json.requestId !== requestId ||
        typeof json.taskId !== "string"
      ) {
        throw new Error(
          `the bridge did not admit the ${label} review task (${response.status} ${String(json.outcome)}: ${String(json.reason ?? "")}); is ${options.requester.login} allowed to request reviews?`,
        );
      }
      const { message } = await operator.thread(json.taskId);
      admitted.push(message);
      return { task: message, request: parseReviewTaskText(message.text) };
    };

    const sessionsBefore = new Set(reviewer.sessions().map((session) => session.sessionId));
    // Work the reviewer must leave alone: valid review requests with the bridge's labels, made by
    // another principal (your login), one of them under the bridge producer's profile name.
    const untrustedTask = async (name: string, as: Board) => {
      const fake = { ...request, requestId: `board-verify:${run}:${untrusted.length}` };
      const { task } = await as.tasks.create(channel, {
        text: formatReviewTaskText(fake),
        labels: {
          kind: "review",
          repository: request.repository.fullName,
          pr: String(request.pullRequest.number),
          head: request.pullRequest.head.sha,
          trigger: "automatic",
          acceptance: "board-verify",
        },
        noSync: true,
      });
      untrusted.push({ name, task });
    };
    await untrustedTask("another principal (your login)", operator);
    await untrustedTask(
      "your login under the bridge producer's profile name",
      operator.as("github-bridge"),
    );
    console.log(`Waiting ${options.idleSeconds}s with only untrusted work on Board…`);
    await sleep(options.idleSeconds * 1000);
    for (const { name, task } of untrusted) {
      const { message, replies } = await wholeThread(operator, task.id);
      const touched = replies.some((reply) => reply.by.actor === reviewerActor);
      record(
        `reviewer leaves work by ${name} unclaimed and unanswered`,
        message.task?.state === "ready" && message.task.epoch === 0 && !touched,
        { task: task.id, state: message.task?.state, epoch: message.task?.epoch, touched },
      );
    }
    const idleSessions = reviewer.sessions().filter((s) => !sessionsBefore.has(s.sessionId));
    record(
      "no model sessions while idle or offered only untrusted work",
      idleSessions.length === 0,
      {
        newSessions: idleSessions.map((s) => s.sessionId),
        idleSeconds: options.idleSeconds,
      },
    );

    // A trusted task: claimed, reviewed in a fresh session and completed with an accepted report.
    const { task: created, request: trusted } = await admit("trusted");
    const admittedAt = Date.now();
    record(
      "the bridge admitted the trusted task as the bridge producer",
      created.by.actor === options.trustedProducer,
      {
        task: created.id,
        by: created.by.actor,
        requestId: trusted.requestId,
      },
    );
    console.log(`Trusted task ${created.id} admitted; waiting up to ${options.waitSeconds}s…`);
    let task: MessageView | undefined;
    for (const deadline = Date.now() + options.waitSeconds * 1000; Date.now() < deadline; ) {
      task = (await wholeThread(operator, created.id)).message;
      if (task.task && !["ready", "claimed"].includes(task.task.state)) break;
      await sleep(timing.pollMs);
    }
    if (
      !record("trusted task completed", task?.task?.state === "completed", {
        task: created.id,
        state: task?.task?.state,
        reason: task?.task?.reason,
      })
    ) {
      return await finish();
    }
    const { replies } = await wholeThread(operator, created.id);
    let result: ReviewResult | undefined;
    try {
      result = parseReviewResult(task?.task?.result ?? "");
    } catch {}
    record("completion result names an accepted report", !!result, { result: task?.task?.result });
    if (!result) return await finish();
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
        attempt.text.includes(trusted.pullRequest.head.sha),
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
        report.binding.requestId === trusted.requestId &&
        report.binding.pullRequest.headSha === trusted.pullRequest.head.sha,
      {
        digestMatches: digest === result.report.sha256,
        verdict: report?.verdict,
        binding: report?.binding,
      },
    );
    record(
      "report is the real review analysis of the fixture staged under the bridge's request id",
      report?.coverage.standards === "performed" &&
        (report.inspection?.files.includes("src/refunds.ts") ?? false) &&
        report.sessions.length > 0,
      {
        requestId: trusted.requestId,
        coverage: report?.coverage,
        inspected: report?.inspection?.files,
        gaps: report?.inspection?.gaps,
        findings: report?.findings.map((finding) => `${finding.severity}: ${finding.title}`),
      },
    );
    const sessions = reviewer.sessions();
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
    const logsAfter = reviewer.logs();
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

    // The gateway's narrowing on the board itself: with the reviewer's own key, nothing beyond
    // its task work in the review channel is possible.
    const refused = async (
      name: string,
      method: string,
      path: string,
      body?: unknown,
      /** Board's own narrowing answers 403, or 404 for what the caller may not see. */
      statuses = [403],
    ) => {
      const response = await gateway.request(method, path, body);
      const json = (await response.json().catch(() => ({}))) as { error?: { code?: string } };
      const entry = { name, status: response.status, code: json.error?.code ?? null };
      refusals.push(entry);
      record(`the gateway refuses the reviewer ${name}`, statuses.includes(response.status), entry);
    };
    const tasksBefore = (await operator.tasks.list({ channel, state: "all" })).tasks.length;
    await refused("creating a task", "POST", "/tasks", {
      channel,
      text: formatReviewTaskText({ ...trusted, requestId: `board-verify:${run}:forged` }),
      labels: { kind: "review" },
    });
    await refused("starting a thread", "POST", "/messages", {
      channel,
      text: "board-verify: a top-level post through the gateway",
    });
    const task$ = `/messages/${encodeURIComponent(created.id)}`;
    await refused("editing the bridge's task", "POST", `${task$}/edit`, {
      text: "board-verify: edited through the gateway",
    });
    await refused("changing the task's labels", "POST", `${task$}/labels`, {
      set: { kind: "triage" },
    });
    // A thread outside the review channel, which a person started.
    elsewhere = await operator.post(`${channel}-elsewhere`, {
      text: `board-verify ${run}: a thread outside the review channel; the reviewer may not see it.`,
      noSync: true,
    });
    const elsewhere$ = `/messages/${encodeURIComponent(elsewhere.id)}`;
    await refused("reading a thread in another channel", "GET", elsewhere$, undefined, [403, 404]);
    await refused(
      "replying in another channel",
      "POST",
      "/messages",
      { re: elsewhere.id, text: "board-verify: a reply outside the review channel" },
      [403, 404],
    );
    const after = await wholeThread(operator, created.id);
    const tasksAfter = (await operator.tasks.list({ channel, state: "all" })).tasks.length;
    record(
      "the refused requests changed nothing on Board",
      after.message.text === created.text &&
        after.message.labels?.kind === "review" &&
        after.replies.length === replies.length &&
        tasksAfter === tasksBefore &&
        (await wholeThread(operator, elsewhere.id)).replies.length === 0,
      { task: created.id, tasksBefore, tasksAfter },
    );

    // Claim loss while reasoning: a person cancels a trusted task as soon as its attempt starts.
    // The stale owner must store no report and cannot complete it.
    const { task: lossTask } = await admit("claim-loss");
    let canceledDuringAttempt = false;
    for (const deadline = Date.now() + options.waitSeconds * 1000; Date.now() < deadline; ) {
      const { message, replies: so } = await wholeThread(operator, lossTask.id);
      if (message.task?.state === "completed") break;
      if (so.some((reply) => reply.by.actor === reviewerActor)) {
        await operator.tasks.cancel(lossTask.id, "board-verify: called off while reviewing");
        canceledDuringAttempt = true;
        break;
      }
      await sleep(Math.min(250, timing.pollMs));
    }
    let lossLogged = false;
    for (const deadline = Date.now() + 120_000; canceledDuringAttempt && Date.now() < deadline; ) {
      lossLogged = stoppedByClaimLoss(reviewer.logs(), lossTask.id);
      if (lossLogged) break;
      await sleep(timing.pollMs);
    }
    const loss = await wholeThread(operator, lossTask.id);
    const lossLogs = reviewer.logs();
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

    const startReviewer = async () => {
      const started = identities(reviewer.logs()).length;
      await reviewer.start();
      for (const deadline = Date.now() + timing.startMs; Date.now() < deadline; ) {
        if (identities(reviewer.logs()).length > started) return;
        await sleep(Math.min(2_000, timing.pollMs));
      }
      throw new Error(`the started reviewer did not reach Board within ${timing.startMs / 1000}s`);
    };
    // Ownership and bounds across processes: held claims, expiry, takeover, stale owners.
    ownership = await ownershipAcceptance({
      operator,
      gateway,
      channel,
      reviewerActor,
      admit: async (label) => (await admit(label)).task,
      waitSeconds: options.waitSeconds,
      timing,
      record,
      reviewerLogs: () => reviewer.logs(),
      sessions: () => reviewer.sessions(),
      stopReviewer: () => reviewer.stop(),
      startReviewer,
    });
    // Recovery of interrupted work: crashes at each step of an attempt, and a real kill/restart.
    recovery = await recoveryAcceptance({
      operator,
      gateway,
      channel,
      reviewerActor,
      admit,
      waitSeconds: options.waitSeconds,
      timing,
      completedEarlier: [created.id],
      record,
      reviewerLogs: () => reviewer.logs(),
      sessions: () => reviewer.sessions(),
      sessionEvidence: (sessionId) => reviewer.sessionEvidence(sessionId),
      killReviewer: () => reviewer.kill(),
      stopReviewer: () => reviewer.stop(),
      startReviewer,
    });
    return await finish({
      task: created.id,
      request: trusted,
      result,
      report,
      replies,
      attemptSessions,
    });
  } catch (error) {
    record("board-verify ran to the end", false, { error: (error as Error).message });
    return await finish();
  } finally {
    for (const task of [...untrusted.map(({ task }) => task), ...admitted]) {
      const state = (await operator.thread(task.id).catch(() => null))?.message.task?.state;
      if (state === "ready" || state === "claimed" || state === "blocked") {
        await operator.tasks.cancel(task.id, "board-verify acceptance task").catch(() => {});
      }
    }
    if (elsewhere) await operator.delete(elsewhere.id).catch(() => {});
    try {
      await reviewer.clearFixtures();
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
    const passed = checks.length > 0 && checks.every((check) => check.status === "PASS");
    if (options.evidenceDir) {
      const files: [string, string][] = [
        [
          "acceptance.json",
          `${JSON.stringify(
            {
              generatedAt: new Date().toISOString(),
              bridge: new URL(options.bridgeUrl).origin,
              board: { channel, trustedProducer: options.trustedProducer },
              acceptancePr: { repository: options.repository, pr: options.pr },
              reviewer: reviewerActor,
              run,
              untrusted: untrusted.map(({ name, task }) => ({ name, task: task.id })),
              refusals,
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
          `${JSON.stringify(reviewer.sessionEvidence(session.sessionId), null, 2)}\n`,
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

const FIXTURES_MODULE = "/app/agents/reviewer/src/acceptance-review.ts";

/** The reviewer container, as `board-verify` observes and controls it through Docker Compose. */
export function dockerReviewer(ctx: DockerContext): BoardVerifyReviewer {
  const fixtures = (change: { stage: StagedFixture[] } | { clear: true }) =>
    execInReviewer<unknown>(
      ctx,
      `import { boardVerifyFixtures } from "${FIXTURES_MODULE}";
console.log(JSON.stringify(await boardVerifyFixtures(${JSON.stringify(change)})));`,
    );
  return {
    running: () => runningReviewerContainer(ctx) !== "",
    logs: () => compose(ctx, ["logs", "--no-color", "reviewer"]),
    sessions: () => listSessions(ctx),
    sessionEvidence: (sessionId) => showSessions(ctx, sessionId),
    stage: (staged) => void fixtures({ stage: staged }),
    clearFixtures: () => void fixtures({ clear: true }),
    kill: () => void compose(ctx, ["kill", "reviewer"]),
    stop: () => void compose(ctx, ["stop", "reviewer"]),
    start: () => void compose(ctx, ["start", "reviewer"]),
  };
}
