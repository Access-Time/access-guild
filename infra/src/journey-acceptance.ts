import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseReviewReport, parseReviewResult } from "@access-guild/contracts/review-report";
import { SUPERSEDED_BY_LABEL } from "@access-guild/contracts/review-task";
import { publicationRecords } from "@access-guild/github/publication-record";
import type { Board, MessageView } from "@vercel/board";
import { bridgeAcceptance, type RepositoryAccessCheck } from "./bridge-acceptance.ts";
import { publicationAcceptance } from "./publication-acceptance.ts";

const PRODUCER_PROFILE = "github-bridge";
const PUBLISHER_PROFILE = "github-publisher";

/**
 * The complete deployed review journey, run by the operator: a controlled repository's seeded PRs
 * go from GitHub's signed delivery through the deployed bridge to the hosted Board, are reviewed
 * by the Docker reviewer with real analysis, and come back as GitHub COMMENT reviews with Board
 * publication records. It composes `bridge-verify` and `publication-verify` and adds what only the whole
 * journey shows: per-PR review content, the trace from task to external review, and the
 * prerequisites still unmet, which it lists as blockers instead of passing them.
 */
export interface JourneyAcceptanceOptions {
  /**
   * `deployed` for the operator's run against the hosted services. `rehearsal` marks a run
   * against local doubles; its evidence says so and it is never deployed acceptance.
   */
  kind: "deployed" | "rehearsal";
  /** The bridge's production origin, e.g. https://<project>.vercel.app */
  url: string;
  /** The controlled repository: enabled on the bridge, with the App installed. */
  repository: string;
  /** Operator-held copy of the App's webhook secret; never printed. */
  webhookSecret: string;
  /** Exact Board principal of the bridge deployment. */
  producer: string;
  /** The bridge's `BOARD_REVIEWER_ACTOR`. */
  reviewerActor: string;
  channel: string;
  team?: string;
  boardName?: string;
  /** Seeded PR without an accessible specification: a disclosed general review. */
  generalPr: number;
  /** Seeded PR linking accessible requirements, with a seeded Standards and Spec defect. */
  specPr?: number;
  /** Seeded PR whose required material the reviewer cannot read: INCOMPLETE, never PASS. */
  incompletePr?: number;
  disallowedRepository?: string;
  forkPr?: number;
  manual?: boolean;
  readOnlyCaller?: string;
  repositoryAccess?: RepositoryAccessCheck;
  /** Seconds to wait for GitHub's own delivery to admit the general PR's task. */
  intakeWaitSeconds: number;
  /** Seconds to wait for each PR's review and publication. */
  waitSeconds: number;
  deniedWaitSeconds: number;
  githubApiUrl?: string;
  /** Operator's read-only GitHub token for a private repository; never printed. */
  githubToken?: string;
  evidenceDir?: string;
}

/** A recorded run of another acceptance command the journey relies on. */
export interface CompanionRun {
  covers: string;
  command: string;
  /** Evidence path relative to the repository root. */
  evidence: string;
}

/**
 * Acceptance runs the journey cannot repeat itself (they need a paused watcher, an inactive
 * webhook, a stand-in reviewer process or a restart), read from their recorded evidence.
 */
export const COMPANION_RUNS: CompanionRun[] = [
  {
    covers: "real-model analysis, the reviewer's tool inventory and denied capabilities",
    command:
      "pnpm factory verify --review --evidence docs/evidence/pr-review-analysis/review-fixes",
    evidence: "docs/evidence/pr-review-analysis/review-fixes/acceptance.json",
  },
  {
    covers: "session and evidence persistence across restarts and local retention",
    command:
      "pnpm factory verify --restart --provider-failure --retention --evidence docs/evidence/factory-foundation",
    evidence: "docs/evidence/factory-foundation/acceptance.json",
  },
  {
    covers: "hosted claim loss, takeover, bounded retries and restart recovery of review work",
    command: "pnpm factory board-verify --evidence docs/evidence/eve-board-task-execution/recovery",
    evidence: "docs/evidence/eve-board-task-execution/recovery/acceptance.json",
  },
  {
    covers: "five-minute reconciliation of a PR whose delivery GitHub never made",
    command:
      "pnpm factory bridge-verify … --missed-pr N --cron-secret-file F --evidence docs/evidence/github-review-intake/missed-pr",
    evidence: "docs/evidence/github-review-intake/missed-pr/bridge-acceptance.json",
  },
  {
    covers: "scheduled publication recovery of a completion whose wake-up was missed",
    command:
      "pnpm factory publication-verify … --recovery --cron-secret-file F --evidence docs/evidence/github-review-publication/recovery",
    evidence: "docs/evidence/github-review-publication/recovery/publication-acceptance.json",
  },
];

/**
 * Behavior proven only by deterministic fault injection at public boundaries (local Board,
 * GitHub double, killed processes). The hosted services cannot be made to fail on demand, so
 * these are never claimed as deployed results.
 */
export const FAULT_INJECTION = [
  {
    behavior: "GitHub outage during delivery, then recovery from the saved report",
    tests: ["apps/github/src/publication-recovery.test.ts", "infra/src/review-journey.test.ts"],
  },
  {
    behavior:
      "timed-out GitHub write and crash between the review and its Board publication record",
    tests: ["apps/github/src/publication-recovery.test.ts"],
  },
  {
    behavior: "claim loss mid-attempt, stale owner refused, crash between report and completion",
    tests: [
      "agents/reviewer/src/review-worker.test.ts",
      "agents/reviewer/src/review-recovery.test.ts",
    ],
  },
  {
    behavior: "duplicate and replayed watcher events, concurrent deliveries",
    tests: ["apps/github/src/publication-recovery.test.ts", "apps/github/src/webhook.test.ts"],
  },
  {
    behavior: "composed rehearsal: built bridge functions, the real reviewer worker, local Board",
    tests: ["infra/src/review-journey.test.ts", "infra/src/journey-acceptance.test.ts"],
  },
];

/** Prerequisites no command can prove on demand yet. */
const UNSUPPORTED = [
  "Headless provider credential refresh: nothing proves on demand that the proxy's provider login refreshes without the operator; observe a review after the login's refresh interval.",
];

export interface JourneyAcceptanceDependencies {
  /** The operator's handle on the team Board (their Vercel login). */
  board: Board;
  reviewerRunning: () => boolean;
  /** Starts the Docker reviewer (`pnpm factory up`) and answers the model it was built with. */
  startReviewer: () => Promise<string>;
  /** The reviewer's non-secret settings from `.env`. */
  reviewerSettings: () => Record<string, string | undefined>;
  /** Services the self-hosted Compose project defines, or null when unreadable. */
  composeServices: () => string[] | null;
  /** Local diagnostic sessions recorded for a review attempt, or null when unreadable. */
  sessionsForAttempt: (attemptId: string) => string[] | null;
  /** A recorded evidence file (repository-relative path), parsed, or null when absent. */
  readEvidence: (path: string) => unknown;
  deployedCrons?: () => Promise<{ path: string; schedule: string }[] | null>;
  registeredWatchers?: () => Promise<string[] | null>;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

interface Check {
  name: string;
  status: "PASS" | "FAIL";
  detail?: unknown;
}

type Expectation = "general" | "spec" | "incomplete";

export type JourneyOutcome = "PASS" | "BLOCKED" | "FAIL";

export async function journeyAcceptance(
  options: JourneyAcceptanceOptions,
  deps: JourneyAcceptanceDependencies,
): Promise<JourneyOutcome> {
  const checks: Check[] = [];
  const blockers: string[] = [];
  const traces: unknown[] = [];
  const composed: Record<string, string | boolean> = {};
  const sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const producerActor = `${options.producer}+${PRODUCER_PROFILE}`;
  const publisherActor = `${options.producer}+${PUBLISHER_PROFILE}`;
  const config: Record<string, unknown> = {
    kind: options.kind,
    bridge: options.url,
    repository: options.repository,
    team: options.team ?? null,
    board: options.boardName ?? null,
    channel: options.channel,
    producer: options.producer,
    reviewerActor: options.reviewerActor,
    seededPrs: {
      general: options.generalPr,
      spec: options.specPr ?? null,
      incomplete: options.incompletePr ?? null,
    },
  };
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
  const block = (why: string) => {
    blockers.push(why);
    console.log(`BLOCKED  ${why}`);
  };
  const evidenceOf = (part: string) =>
    options.evidenceDir ? { evidenceDir: join(options.evidenceDir, part) } : {};

  // 0. Preconditions: a deployed bridge, and a reviewer configured for exactly this journey.
  if (options.kind === "deployed" && new URL(options.url).protocol !== "https:") {
    block(`the bridge URL ${options.url} is not an https deployment; a local run is a rehearsal`);
  }
  if (options.kind === "rehearsal") {
    block("rehearsal against local doubles: not deployed acceptance, whatever its checks say");
  }
  const env = deps.reviewerSettings();
  const mismatches = [
    ["BOARD_REVIEW_CHANNEL", env.BOARD_REVIEW_CHANNEL === options.channel, options.channel],
    [
      "BOARD_TRUSTED_PRODUCER",
      env.BOARD_TRUSTED_PRODUCER === options.producer ||
        env.BOARD_TRUSTED_PRODUCER === producerActor,
      options.producer,
    ],
    ["BOARD_TEAM", options.team === undefined || env.BOARD_TEAM === options.team, options.team],
    ["BOARD_NAME", (env.BOARD_NAME || undefined) === options.boardName, options.boardName ?? ""],
    [
      "GITHUB_BRIDGE_URL",
      !!env.GITHUB_BRIDGE_URL &&
        new URL(env.GITHUB_BRIDGE_URL).origin === new URL(options.url).origin,
      `${new URL(options.url).origin}/api/github/repository-access`,
    ],
  ].filter(([, matches]) => !matches);
  for (const [name, , expected] of mismatches) {
    block(
      `the reviewer's ${name} is ${JSON.stringify(env[name as string] ?? null)}, not ${JSON.stringify(expected)} (rerun \`pnpm factory board-setup\` or \`bridge-access\`; board-verify points it elsewhere)`,
    );
  }
  if (!options.specPr) block("no seeded spec PR (--spec-pr): Standards and Spec findings unproven");
  if (!options.incompletePr) {
    block("no seeded incomplete-context PR (--incomplete-pr): INCOMPLETE handling unproven");
  }
  if (!options.repositoryAccess) {
    block("repository access through the deployed bridge not checked (--repository-access)");
  }
  if (!options.readOnlyCaller) {
    block("unauthorized manual requester not checked (--manual --read-only-caller LOGIN)");
  }
  if (!options.disallowedRepository) {
    block("disallowed repository not checked (--disallowed-repo OWNER/NAME)");
  }
  if (!options.forkPr) block("fork PR checkout not checked (--fork-pr N)");
  for (const companion of COMPANION_RUNS) {
    const recorded = companionStatus(deps.readEvidence(companion.evidence));
    if (recorded === "pass") continue;
    block(
      `${companion.covers}: ${recorded === "missing" ? "no recorded run" : "its recorded run did not pass"} at ${companion.evidence} (${companion.command})`,
    );
  }
  for (const unsupported of UNSUPPORTED) block(unsupported);
  const services = deps.composeServices();
  record(
    "the self-hosted runtime is only the proxy and the reviewer: no coordinator, task database or tunnel",
    services !== null && [...services].sort().join(",") === "proxy,reviewer",
    { services },
  );
  if (mismatches.length > 0) {
    console.log("The reviewer is not configured for this journey; nothing else was run.");
    return finish();
  }

  // 1. Intake through the deployed bridge, with the reviewer stopped (bridge-verify).
  if (deps.reviewerRunning()) {
    block(
      "the Docker reviewer is running: stop it (`pnpm factory down`) so intake is proven alone",
    );
    return finish();
  }
  const intake = await bridgeAcceptance(
    {
      url: new URL("/api/github/webhook", options.url).toString(),
      repository: options.repository,
      pr: options.generalPr,
      webhookSecret: options.webhookSecret,
      channel: options.channel,
      producer: options.producer,
      waitSeconds: options.intakeWaitSeconds,
      ...(options.forkPr ? { forkPr: options.forkPr } : {}),
      ...(options.disallowedRepository
        ? { disallowedRepository: options.disallowedRepository }
        : {}),
      manual: options.manual === true,
      ...(options.readOnlyCaller ? { readOnlyCaller: options.readOnlyCaller } : {}),
      ...(options.repositoryAccess ? { repositoryAccess: options.repositoryAccess } : {}),
      ...evidenceOf("intake"),
    },
    {
      board: deps.board,
      reviewerRunning: deps.reviewerRunning,
      ...(deps.fetch ? { fetch: deps.fetch } : {}),
      ...(deps.sleep ? { sleep: deps.sleep } : {}),
    },
  );
  composed.intake = intake;
  if (!record("intake through the deployed bridge (bridge-verify) passed", intake)) return finish();

  // 2. The publication watcher is registered before any completion it should wake on, then the
  // reviewer runs the review work it finds on Board.
  const registration = await (deps.fetch ?? fetch)(new URL("/api/board/watchers", options.url), {
    method: "POST",
  }).catch(() => null);
  record("the bridge's Board route answered the watcher registration", registration !== null, {
    status: registration?.status,
  });
  const model = await deps.startReviewer();
  config.model = `local-proxy/${model}`;
  record("the Docker reviewer started with its configured model", !!model, { model });

  // 3. Each seeded PR is reviewed, completed and published (publication-verify), then judged.
  const seeded: [number, Expectation][] = [[options.generalPr, "general"]];
  if (options.specPr) seeded.push([options.specPr, "spec"]);
  if (options.incompletePr) seeded.push([options.incompletePr, "incomplete"]);
  let forged = false;
  for (const [pr, expectation] of seeded) {
    const tasks = await settledTasks(pr);
    const failed = tasks.filter((task) => task.task?.state === "failed");
    if (expectation === "incomplete" && failed.length > 0) {
      await checkFailedNotPublished(pr, failed);
      continue;
    }
    const published = await publicationAcceptance(
      {
        url: options.url,
        repository: options.repository,
        pr,
        channel: options.channel,
        producer: options.producer,
        reviewerActor: options.reviewerActor,
        waitSeconds: options.waitSeconds,
        deniedWaitSeconds: options.deniedWaitSeconds,
        forgery: !forged,
        ...(options.githubApiUrl ? { githubApiUrl: options.githubApiUrl } : {}),
        ...(options.githubToken ? { githubToken: options.githubToken } : {}),
        ...evidenceOf(`publication-pr-${pr}`),
      },
      {
        board: deps.board,
        ...(deps.registeredWatchers ? { registeredWatchers: deps.registeredWatchers } : {}),
        ...(deps.fetch ? { fetch: deps.fetch } : {}),
        ...(deps.sleep ? { sleep: deps.sleep } : {}),
      },
    );
    forged = true;
    composed[`publication-pr-${pr}`] = published;
    record(`PR ${pr}: publication (publication-verify) passed`, published);
    await judge(pr, expectation, await settledTasks(pr));
  }
  return finish();

  /** The bridge's current review tasks for a PR, once none is ready or claimed any more. */
  async function settledTasks(pr: number): Promise<MessageView[]> {
    let current: MessageView[] = [];
    for (let waited = 0; ; waited += 5) {
      const { tasks } = await deps.board.tasks.list({
        channel: options.channel,
        state: "all",
        label: { kind: "review", repository: options.repository, pr: String(pr) },
      });
      current = tasks
        .map((entry) => entry.message)
        .filter(
          (message) =>
            message.task?.by === producerActor &&
            message.labels?.[SUPERSEDED_BY_LABEL] === undefined &&
            message.task.state !== "canceled",
        );
      const settled = current.every((task) =>
        ["completed", "failed"].includes(task.task?.state ?? ""),
      );
      if ((current.length > 0 && settled) || waited >= options.waitSeconds) return current;
      await sleep(5_000);
    }
  }

  async function thread(taskId: string): Promise<MessageView[]> {
    const replies: MessageView[] = [];
    for (let after = taskId; replies.length < 3000; ) {
      const page = await deps.board.thread(taskId, { limit: 100, after });
      replies.push(...page.replies);
      const last = page.replies.at(-1)?.id;
      if (page.replies.length < 100 || !last) break;
      after = last;
    }
    return replies;
  }

  /** A review that could not finish: INCOMPLETE evidence on a failed task, nothing published. */
  async function checkFailedNotPublished(pr: number, failed: MessageView[]) {
    await sleep(options.deniedWaitSeconds * 1000);
    for (const task of failed) {
      const replies = await thread(task.id);
      const evidence = replies.some(
        (reply) =>
          reply.by.actor === options.reviewerActor && reply.text.includes("review-incomplete"),
      );
      record(
        `PR ${pr}: the review that could not finish is a failed task with INCOMPLETE evidence`,
        evidence,
        { taskId: task.id, state: task.task?.state, reason: task.task?.reason },
      );
      record(
        `PR ${pr}: a failed review task is never published`,
        publicationRecords(replies, publisherActor).length === 0,
        { taskId: task.id },
      );
    }
  }

  /** What only the whole journey shows: the review's content and its trace, per seeded PR. */
  async function judge(pr: number, expectation: Expectation, tasks: MessageView[]) {
    const reviewIds = new Set<number>();
    const completed = tasks.filter((task) => task.task?.state === "completed");
    for (const task of completed) {
      const result = parseReviewResult(task.task?.result ?? "");
      const report = parseReviewReport(
        JSON.parse(await (await deps.board.download(result.report.attachment)).text()),
      );
      const publication = publicationRecords(await thread(task.id), publisherActor).find(
        (entry) => entry.status === "published",
      );
      if (publication?.review) reviewIds.add(publication.review.id);
      const sessions = deps.sessionsForAttempt(result.attemptId);
      const trace = {
        pr,
        taskId: task.id,
        attemptId: result.attemptId,
        reportSha256: result.report.sha256,
        verdict: report.verdict,
        sessions,
        review: publication?.review ?? null,
      };
      traces.push(trace);
      const where = `PR ${pr} task ${task.id}`;
      record(
        `${where}: confidence 1–5 with its rationale, bound to the reviewed commit`,
        report.confidence.score >= 1 &&
          report.confidence.score <= 5 &&
          report.confidence.rationale.trim() !== "" &&
          report.binding.pullRequest.headSha === task.labels.head &&
          publication?.reviewedHead === task.labels.head,
        { confidence: report.confidence.score, head: task.labels.head },
      );
      if (report.coverage.standards === "performed") {
        record(
          `${where}: the reviewer's own static inspection is stated apart from CI evidence`,
          report.limitations.some((limit) => /static inspection/i.test(limit)) &&
            (report.externalEvidence ?? []).every((entry) => entry.kind === "ci"),
          { externalEvidence: report.externalEvidence?.length ?? 0 },
        );
        record(
          `${where}: task → attempt → local sessions → report → GitHub review trace`,
          sessions !== null && sessions.length > 0 && publication?.review !== undefined,
          trace,
        );
      }
      if (expectation === "general") {
        record(
          `${where}: no accessible spec makes a disclosed general review, no invented requirement`,
          report.coverage.spec === "unavailable" &&
            report.findings.every((finding) => finding.axis !== "spec" && !finding.requirement),
          { spec: report.coverage.spec, verdict: report.verdict },
        );
      } else if (expectation === "spec") {
        const blocking = report.findings.filter((finding) => finding.severity === "blocking");
        record(
          `${where}: the seeded Standards and Spec defects are blocking findings, verdict FAIL`,
          report.coverage.spec === "performed" &&
            report.verdict === "FAIL" &&
            blocking.some((finding) => finding.axis === "standards" && !!finding.source) &&
            blocking.some((finding) => finding.axis === "spec" && !!finding.requirement),
          {
            spec: report.coverage.spec,
            verdict: report.verdict,
            blocking: blocking.map((finding) => `${finding.axis}: ${finding.title}`),
          },
        );
      } else {
        record(
          `${where}: inspection that could not finish is published as INCOMPLETE, never PASS`,
          report.verdict === "INCOMPLETE" && report.limitations.length > 0,
          { verdict: report.verdict, gaps: report.inspection?.gaps.length ?? 0 },
        );
      }
    }
    record(
      `PR ${pr}: each completed review task has its own published GitHub review`,
      completed.length > 0 && reviewIds.size === completed.length,
      { tasks: completed.map((task) => task.id), reviews: [...reviewIds] },
    );
  }

  function finish(): JourneyOutcome {
    const failedChecks = checks.some((check) => check.status === "FAIL");
    const outcome: JourneyOutcome = failedChecks
      ? "FAIL"
      : blockers.length > 0
        ? "BLOCKED"
        : "PASS";
    if (options.evidenceDir) {
      const report = `${JSON.stringify(
        {
          at: new Date().toISOString(),
          kind: options.kind,
          note:
            options.kind === "deployed"
              ? "Real services: the deployed bridge, GitHub, the hosted Board and the Docker reviewer with its configured model. Fault injection below is deterministic and local, not part of this run."
              : "Rehearsal against local doubles (built bridge functions, GitHub double, local Board). Not deployed acceptance.",
          outcome,
          config,
          checks,
          blockers,
          composed,
          traces,
          faultInjection: FAULT_INJECTION,
        },
        null,
        2,
      )}\n`;
      const secrets = [options.webhookSecret, options.githubToken, options.repositoryAccess?.key];
      if (secrets.some((secret) => secret && report.includes(secret))) {
        console.log("FAIL  evidence would contain a secret; not written");
        return "FAIL";
      }
      mkdirSync(options.evidenceDir, { recursive: true });
      writeFileSync(join(options.evidenceDir, "journey-acceptance.json"), report);
      console.log(`Evidence written to ${options.evidenceDir}`);
    }
    console.log(
      `Journey: ${outcome}${blockers.length > 0 ? ` (${blockers.length} blocker(s) listed above)` : ""}`,
    );
    return outcome;
  }
}

/** Whether recorded evidence of another acceptance run passed: every check it lists passed. */
function companionStatus(evidence: unknown): "pass" | "fail" | "missing" {
  if (evidence === null || evidence === undefined) return "missing";
  const checks = (evidence as { checks?: unknown }).checks;
  if (!Array.isArray(checks) || checks.length === 0) return "fail";
  return checks.every((check) => (check as { status?: unknown }).status === "PASS")
    ? "pass"
    : "fail";
}
