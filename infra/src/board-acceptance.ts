import { createHash, randomBytes } from "node:crypto";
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
import { type Board, BoardError, type MessageView } from "@vercel/board";
import {
  type GatewayClaim,
  type ReviewerGateway,
  reviewerGateway,
} from "./board-gateway-client.ts";
import { wholeThread } from "./board-thread.ts";
import { compose, type DockerContext, execInReviewer, runningReviewerContainer } from "./docker.ts";
import {
  listSessions,
  type SessionEvidence,
  type SessionReference,
  showSessions,
} from "./evidence.ts";
import {
  BOARD_VERIFY_BRANCHES,
  type BoardVerifyRepository,
  boardVerifyRepository,
} from "./review-acceptance.ts";
import { scanForSecrets } from "./secret-scan.ts";

export interface BoardAcceptanceOptions {
  /** The deployed bridge's origin (`GITHUB_BRIDGE_URL`): its Board gateway. */
  bridgeUrl: string;
  /** The reviewer access key: the reviewer's own, to act as the reviewer through the gateway. */
  reviewerKey: string;
  channel: string;
  /** The bridge producer actor the reviewer trusts (`BOARD_TRUSTED_PRODUCER`). */
  trustedProducer: string;
  /** Enabled acceptance repository, where the operator opens the PR between the fixture's branches. */
  repository: string;
  /** Seconds the reviewer must stay idle with only untrusted work on Board. */
  idleSeconds: number;
  /** Seconds to wait for the acceptance PR's task, and for its completion. */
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
  /** A graceful stop, as `docker compose stop` does. */
  stop(): void | Promise<void>;
  /** Starts the stopped or killed reviewer again on the same workspace and evidence. */
  start(): void | Promise<void>;
}

/** How long a run waits for things; the hosted defaults suit Vercel's board and a real model. */
export interface BoardVerifyTiming {
  /** Between reads of Board while waiting for the reviewer. */
  pollMs: number;
  /** Between renewals of the claim the run holds while the reviewer must leave the task alone. */
  holdMs: number;
  /** Leases the run asks for, shortest first (Board may refuse the shorter ones). */
  shortLeases: number[];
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
  skewMs: 15_000,
  startMs: 180_000,
  claimWaitMs: 30_000,
};

export interface BoardAcceptanceDependencies {
  /** Your Vercel login on the team board: observes, and cancels as a person would. */
  operator: Board;
  /**
   * Asks the operator to open the acceptance PR now, while the reviewer is stopped. The hosted run
   * prints the instruction; a rehearsal opens the PR itself.
   */
  openPullRequest?: (instruction: string) => void | Promise<void>;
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

/**
 * Why `board-verify` cannot stage its fixture, or undefined when it can: the reviewer reads staged
 * fixtures only with `REVIEW_ACCEPTANCE_FIXTURES=on`, set in `.env` (`configured`) and in the
 * running container (`running`, undefined when the reviewer is not running).
 */
export function acceptanceFixturesProblem(
  configured: string | undefined,
  running: string | undefined,
): string | undefined {
  if (configured !== "on") {
    return "board-verify needs the reviewer's acceptance fixtures on: add REVIEW_ACCEPTANCE_FIXTURES=on to .env and run `pnpm factory up`. Remove it and run `pnpm factory up` again after the run.";
  }
  if (running === undefined) return undefined;
  if (running !== "on") {
    return "The running reviewer started with acceptance fixtures off, but .env turns them on: run `pnpm factory up` to restart it with REVIEW_ACCEPTANCE_FIXTURES=on.";
  }
  return undefined;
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

/** Hosted Board leases are capped at five minutes; allow clock skew between Board and host. */
const LEASE_CAP_MS = 5 * 60_000 + 15_000;

/** Claims a task as the reviewer's own actor with the shortest lease the board grants. */
async function claimShort(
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
 * Hosted acceptance of the reviewer's Board lifecycle through the deployed bridge. The trusted task
 * is the one the bridge admits when the operator opens the acceptance PR, so it carries the bridge
 * producer actor the reviewer trusts. The run stops the reviewer before the PR is opened, then
 * holds the task as the reviewer's own actor through the Board gateway while it stages the fixture
 * and offers the restarted reviewer only untrusted work. Released, the task is reviewed from the
 * fixture staged under the bridge's request id. The run acts as the reviewer only through the
 * gateway, with the reviewer access key, also to prove the gateway's refusals. Your Vercel login
 * observes, and cancels tasks as a person would.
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
  let acceptance: MessageView | undefined;
  let elsewhere: MessageView | undefined;
  let reviewerActor = "";
  let pr: number | null = null;
  const startReviewer = async () => {
    const started = identities(reviewer.logs()).length;
    await reviewer.start();
    for (const deadline = Date.now() + timing.startMs; Date.now() < deadline; ) {
      if (identities(reviewer.logs()).length > started) return;
      await sleep(Math.min(2_000, timing.pollMs));
    }
    throw new Error(`the started reviewer did not reach Board within ${timing.startMs / 1000}s`);
  };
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

    // The reviewer stops, so the task the bridge admits for the acceptance PR waits for the run.
    // Its last claim-and-wait ends within the gateway's cap.
    await reviewer.stop();
    await sleep(timing.claimWaitMs);
    const askedAt = Date.now();
    await (deps.openPullRequest ?? console.log)(
      `Open the acceptance PR now, from ${BOARD_VERIFY_BRANCHES.head} into ${BOARD_VERIFY_BRANCHES.base} in ${options.repository} (close an earlier one first):\n  gh pr create --repo ${options.repository} --base ${BOARD_VERIFY_BRANCHES.base} --head ${BOARD_VERIFY_BRANCHES.head} --title "board-verify ${run}" --body "Acceptance fixture."\nWaiting up to ${options.waitSeconds}s for the bridge to admit its review task…`,
    );
    for (const deadline = Date.now() + options.waitSeconds * 1000; Date.now() < deadline; ) {
      acceptance = (
        await operator.tasks.list({
          channel,
          state: "all",
          label: { kind: "review", repository: options.repository },
        })
      ).tasks
        .map((summary) => summary.message)
        .find(
          (message) =>
            message.labels?.trigger === "automatic" &&
            message.task?.owner === bridgePrincipal &&
            message.task?.state === "ready" &&
            Date.parse(message.createdAt) >= askedAt - timing.skewMs,
        );
      if (acceptance) break;
      await sleep(timing.pollMs);
    }
    let request: ReviewRequest | undefined;
    try {
      request = acceptance ? parseReviewTaskText(acceptance.text) : undefined;
    } catch {}
    pr = request?.pullRequest.number ?? null;
    const fixture = request ? stagedFixtureFor(request, repo) : null;
    if (
      !record("the bridge admitted the acceptance PR at the fixture's commits", !!fixture, {
        repository: options.repository,
        task: acceptance?.id ?? null,
        pr,
        head: request?.pullRequest.head.sha ?? null,
        fixtureHead: repo.headSha,
        hint: fixture
          ? undefined
          : "Push the fixture (`pnpm factory board-verify --fixture-repository DIR`) and open the PR from its branches after installing the App.",
      }) ||
      !acceptance ||
      !request ||
      !fixture
    ) {
      return await finish();
    }
    const created = acceptance;
    const trusted = request;
    record(
      "the bridge admitted the trusted task as the bridge producer",
      created.by.actor === options.trustedProducer,
      { task: created.id, by: created.by.actor, requestId: trusted.requestId },
    );

    // The run holds the task as the reviewer's own actor, stages its fixture in the started
    // reviewer, and offers it only untrusted work meanwhile.
    const hold = await claimShort(gateway, created.id, timing.shortLeases);
    await startReviewer();
    await reviewer.stage([fixture]);
    const sessionsBefore = new Set(reviewer.sessions().map((session) => session.sessionId));
    // Work the reviewer must leave alone: valid review requests with the bridge's labels, made by
    // another principal (your login), one of them under the bridge producer's profile name.
    const untrustedTask = async (name: string, as: Board) => {
      const fake = { ...trusted, requestId: `board-verify:${run}:${untrusted.length}` };
      const { task } = await as.tasks.create(channel, {
        text: formatReviewTaskText(fake),
        labels: {
          kind: "review",
          repository: trusted.repository.fullName,
          pr: String(trusted.pullRequest.number),
          head: trusted.pullRequest.head.sha,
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
    for (const until = Date.now() + options.idleSeconds * 1000; Date.now() < until; ) {
      await sleep(Math.max(0, Math.min(timing.holdMs, until - Date.now())));
      await hold.renew(timing.shortLeases[0]);
    }
    for (const { name, task } of untrusted) {
      const { message, replies } = await wholeThread(operator, task.id);
      const touched = replies.some((reply) => reply.by.actor === reviewerActor);
      record(
        `reviewer leaves work by ${name} unclaimed and unanswered`,
        message.task?.state === "ready" && message.task.epoch === 0 && !touched,
        { task: task.id, state: message.task?.state, epoch: message.task?.epoch, touched },
      );
    }
    const held = await wholeThread(operator, created.id);
    record(
      "reviewer leaves the trusted task alone while another process holds it",
      held.message.task?.state === "claimed" &&
        held.message.task.epoch === hold.epoch &&
        held.replies.length === 0,
      { task: created.id, state: held.message.task?.state, epoch: held.message.task?.epoch },
    );
    const idleSessions = reviewer.sessions().filter((s) => !sessionsBefore.has(s.sessionId));
    record(
      "no model sessions while idle or offered only untrusted work",
      idleSessions.length === 0,
      {
        newSessions: idleSessions.map((s) => s.sessionId),
        idleSeconds: options.idleSeconds,
      },
    );

    // The trusted task: claimed, reviewed in a fresh session and completed with an accepted report.
    await hold.release();
    const admittedAt = Date.now();
    console.log(`Trusted task ${created.id} released; waiting up to ${options.waitSeconds}s…`);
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
    for (const task of [
      ...untrusted.map(({ task }) => task),
      ...(acceptance ? [acceptance] : []),
    ]) {
      const state = (await operator.thread(task.id).catch(() => null))?.message.task?.state;
      if (state === "ready" || state === "claimed" || state === "blocked") {
        await operator.tasks.cancel(task.id, "board-verify acceptance task").catch(() => {});
      }
    }
    if (elsewhere) await operator.delete(elsewhere.id).catch(() => {});
    if (!reviewer.running()) {
      await startReviewer().catch(() =>
        console.log("The reviewer did not start again; run `pnpm factory up`."),
      );
    }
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
              acceptancePr: { repository: options.repository, pr },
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
    stop: () => void compose(ctx, ["stop", "reviewer"]),
    start: () => void compose(ctx, ["start", "reviewer"]),
  };
}
