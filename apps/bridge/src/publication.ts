import { createHash, randomUUID } from "node:crypto";
import { parseReviewTaskText, type ReviewRequest } from "@access-guild/contracts";
import { SUPERSEDED_BY_LABEL } from "@access-guild/contracts/pull-request-task";
import type { ReportBinding } from "@access-guild/contracts/report-binding";
import { type Board, BoardError, type MessageView } from "@vercel/board";
import { type BridgeConfig, BridgeConfigError } from "./admission.ts";
import {
  GitHubAccessDenied,
  GitHubApp,
  GitHubAppRejected,
  GitHubUnavailable,
} from "./github-app.ts";
import {
  DEFAULT_MAX_DELIVERY_ATTEMPTS,
  formatPublicationRecord,
  PUBLICATION_LABEL,
  PUBLICATION_RECORD_SCHEMA,
  type PublicationRecord,
  publicationRecordOf,
  threadReplies,
} from "./publication-record.ts";
import { isRepositoryEnabled } from "./repository-policy.ts";
import { isBridgeTask } from "./supersession.ts";

const PUBLICATION_PERMISSIONS = { pull_requests: "write" } as const;
const DEFAULT_DEADLINE_MS = 30_000;
const DEFAULT_IN_FLIGHT_MS = 120_000;

export interface PublicationOptions {
  channel: string;
  config: () => BridgeConfig;
  producerActor: () => Promise<string>;
  githubFetch?: typeof fetch;
  log?: (entry: Record<string, unknown>) => void;
  deadlineMs?: number;
  now?: () => number;
  inFlightMs?: number;
  maxDeliveryAttempts?: number;
}

export type PublicationContext = PublicationOptions & { board: Board };

export interface TaskCompletion {
  taskId: string;
  epoch: number;
  result: string | null;
  completedBy: string | null;
}

export type PublicationOutcome =
  | "published"
  | "already-published"
  | "withheld"
  | "failed"
  | "retrying"
  | "in-progress"
  | "ignored";

type Cause = NonNullable<PublicationRecord["cause"]>;

class NotPublished extends Error {
  readonly status: "withheld" | "failed";
  readonly cause: Cause;

  constructor(status: "withheld" | "failed", cause: Cause, reason: string) {
    super(reason);
    this.status = status;
    this.cause = cause;
  }
}

export const withheld = (cause: Cause, reason: string) =>
  new NotPublished("withheld", cause, reason);
export const failed = (cause: Cause, reason: string) => new NotPublished("failed", cause, reason);

interface AgentResult {
  attemptId: string;
  report: { message: string; attachment: string; sha256: string };
}

interface BoundReport {
  binding: ReportBinding;
}

export interface AcceptedResult<Result, Report> {
  request: ReviewRequest;
  result: Result;
  report: Report;
}

export interface GitHubSession {
  github: GitHubApp;
  token: string;
}

export interface PublicationTarget {
  taskId: string;
  root: MessageView;
  marker: string;
  config: BridgeConfig;
  context: PublicationContext;
  log: (entry: Record<string, unknown>) => void;
  connect: () => Promise<GitHubSession>;
  checkPullRequest: (session: GitHubSession) => Promise<void>;
  checkNotSuperseded: () => void;
}

export interface Delivered {
  summary: string;
  record: Pick<PublicationRecord, "review" | "walkthrough">;
  details: Record<string, unknown>;
}

export interface PublicationKindSpec<Result extends AgentResult, Report extends BoundReport> {
  taskKind: string;
  agent: { role: string; setting: string; actor: (config: BridgeConfig) => string | undefined };
  reportName: string;
  parseResult: (text: string) => Result;
  parseReport: (value: unknown) => Report;
  matchesResult?: (report: Report, result: Result) => boolean;
  marker: (accepted: AcceptedResult<Result, Report>, taskId: string) => string;
  deliver: (
    accepted: AcceptedResult<Result, Report>,
    target: PublicationTarget,
  ) => Promise<Delivered>;
  attempts: { recordPrefix: string; locked: boolean };
  wording: {
    notPublished: string;
    delivery: string;
    publishes: string;
    covers: string;
    targetRepository: string;
  };
}

export interface PublicationKind {
  taskKind: string;
  publish: (completion: TaskCompletion, context: PublicationContext) => Promise<PublicationOutcome>;
  onClaimed?: (taskId: string, epoch: number, context: PublicationContext) => Promise<unknown>;
  onFailed?: (taskId: string, context: PublicationContext) => Promise<unknown>;
}

export function publicationKind<Result extends AgentResult, Report extends BoundReport>(
  spec: PublicationKindSpec<Result, Report>,
): PublicationKind {
  return {
    taskKind: spec.taskKind,
    publish: (completion, context) => publishCompletion(spec, completion, context),
  };
}

async function publishCompletion<Result extends AgentResult, Report extends BoundReport>(
  kind: PublicationKindSpec<Result, Report>,
  completion: TaskCompletion,
  context: PublicationContext,
): Promise<PublicationOutcome> {
  const { board } = context;
  const { taskId } = completion;
  const log = context.log ?? ((entry) => console.info(JSON.stringify(entry)));
  const note = (outcome: PublicationOutcome, details: Record<string, unknown> = {}) => {
    log({ event: "publication", kind: kind.taskKind, outcome, taskId, ...details });
    return outcome;
  };
  const now = context.now ?? Date.now;

  const [publisher, producer, { message: root }] = await Promise.all([
    board.me(),
    context.producerActor(),
    board.thread(taskId, { limit: 1 }),
  ]);
  if (!root.task || !isBridgeTask(root, context.channel, producer, kind.taskKind)) {
    return note("ignored", { reason: `not a task of kind ${kind.taskKind} this bridge admitted` });
  }
  if (
    root.task.state !== "completed" ||
    root.task.epoch !== completion.epoch ||
    root.task.result !== completion.result
  ) {
    return note("ignored", { reason: `task is ${root.task.state}, not this completion` });
  }

  const replies = await threadReplies(board, taskId);
  const history = deliveryHistory(replies, publisher.actor, completion.epoch);
  const settle = async (status: PublicationRecord["status"]) => {
    if (root.labels[PUBLICATION_LABEL] !== status) {
      await board.label(taskId, { set: { [PUBLICATION_LABEL]: status } });
    }
  };
  if (history.published) {
    await settle("published");
    return note("already-published", { reason: "already published" });
  }
  const latest = history.attempts.at(-1);
  if (latest?.final) {
    await settle(latest.final.status);
    return note("ignored", { reason: `already ${latest.final.status}` });
  }
  if (
    latest &&
    !latest.unavailable &&
    now() - latest.startedAt < (context.inFlightMs ?? DEFAULT_IN_FLIGHT_MS)
  ) {
    return note("in-progress", { attempt: latest.attempt });
  }

  const delivery = {
    attempt: (latest?.attempt ?? 0) + 1,
    by: "watcher" as const,
    run: randomUUID(),
  };
  const { recordPrefix, locked } = kind.attempts;
  const recordId = (status: PublicationRecord["status"], transient: boolean) =>
    locked
      ? `${recordPrefix}:${taskId}:e${completion.epoch}:a${delivery.attempt}:${transient ? "unavailable" : status}`
      : `${recordPrefix}:${taskId}:e${completion.epoch}:${transient ? `unavailable-${delivery.attempt}` : "final"}`;
  let known: Partial<PublicationRecord> = {};
  const record = async (
    status: PublicationRecord["status"],
    summary: string,
    extra: Partial<PublicationRecord> = {},
    transient = false,
  ) => {
    const entry: PublicationRecord = {
      schema: PUBLICATION_RECORD_SCHEMA,
      status,
      taskId,
      completionEpoch: completion.epoch,
      delivery,
      ...known,
      ...extra,
      at: new Date(now()).toISOString(),
    };
    try {
      await board.reply(taskId, {
        text: formatPublicationRecord(entry, summary),
        noSync: true,
        id: recordId(status, transient),
      });
    } catch (error) {
      if (!locked && error instanceof BoardError && error.code === "duplicate_id") return;
      throw error;
    }
    await board.label(taskId, { set: { [PUBLICATION_LABEL]: status } });
  };

  if (locked) {
    const started = formatPublicationRecord(
      {
        schema: PUBLICATION_RECORD_SCHEMA,
        status: "pending",
        taskId,
        completionEpoch: completion.epoch,
        delivery,
        at: new Date(now()).toISOString(),
      },
      `Delivering the accepted ${kind.reportName} to GitHub (attempt ${delivery.attempt}, ${delivery.by}).`,
    );
    if (!(await holdsAttempt(board, taskId, recordId("pending", false), started, delivery.run))) {
      return note("in-progress", { attempt: delivery.attempt });
    }
  }
  const deadline = AbortSignal.timeout(context.deadlineMs ?? DEFAULT_DEADLINE_MS);
  if (locked) await board.label(taskId, { set: { [PUBLICATION_LABEL]: "pending" } });

  const { wording } = kind;
  try {
    const config = configOf(kind, context);
    const accepted = await acceptedResult(kind, completion, root, replies, config, board);
    const { binding } = accepted.report;
    const marker = kind.marker(accepted, taskId);
    known = {
      attemptId: binding.attemptId,
      requestId: accepted.request.requestId,
      reportSha256: accepted.result.report.sha256,
      marker,
      repository: accepted.request.repository.fullName,
      pullRequest: accepted.request.pullRequest.number,
      reviewedHead: binding.pullRequest.headSha,
    };
    const { request } = accepted;
    const repository = request.repository.fullName;
    const head = binding.pullRequest.headSha;
    const target: PublicationTarget = {
      taskId,
      root,
      marker,
      config,
      context,
      log,
      connect: async () => {
        const github = new GitHubApp({
          apiUrl: config.githubApiUrl,
          appId: config.appId,
          privateKey: config.privateKey,
          signal: deadline,
          ...(context.githubFetch ? { fetch: context.githubFetch } : {}),
        });
        const installation = await github.repositoryInstallationGrant(repository);
        if (installation.permissions.pull_requests !== "write") {
          throw failed(
            "permission",
            `the App installation lacks Pull requests: Read and write, needed to publish ${wording.publishes}`,
          );
        }
        const token = await github.installationToken(
          installation.id,
          request.repository.id,
          PUBLICATION_PERMISSIONS,
        );
        return { github, token };
      },
      checkPullRequest: async ({ github, token }) => {
        const pr = await github.pullRequest(token, repository, request.pullRequest.number);
        if (pr.base.repositoryId !== request.repository.id) {
          throw withheld(
            "authority",
            `the pull request no longer targets ${wording.targetRepository}`,
          );
        }
        if (pr.state !== "open") throw withheld("stale", "the pull request is no longer open");
        if (pr.head.sha !== head) {
          throw withheld(
            "stale",
            `the PR head moved to ${pr.head.sha}; ${wording.covers} covers ${head}`,
          );
        }
      },
      checkNotSuperseded: () => {
        const superseded = root.labels[SUPERSEDED_BY_LABEL];
        if (superseded !== undefined) {
          throw withheld("stale", `the task was superseded by head ${superseded}`);
        }
      },
    };
    const delivered = await withGitHubFailures(() => kind.deliver(accepted, target));
    await record("published", delivered.summary, delivered.record);
    return note("published", delivered.details);
  } catch (error) {
    if (error instanceof GitHubUnavailable) {
      const limit = context.maxDeliveryAttempts ?? DEFAULT_MAX_DELIVERY_ATTEMPTS;
      if (delivery.attempt >= limit) {
        const reason = `${error.message}; gave up after ${delivery.attempt} delivery attempts`;
        await record("failed", `${wording.delivery} failed: ${reason}`, {
          cause: "unavailable",
          reason,
        });
        return note("failed", { cause: "unavailable", reason });
      }
      const reason = `${error.message}; Board runs the watcher again (attempt ${delivery.attempt} of ${limit})`;
      await record(
        "pending",
        `${wording.delivery} is pending: ${reason}`,
        { cause: "unavailable", reason },
        true,
      );
      return note("retrying", { cause: "unavailable", reason });
    }
    if (!(error instanceof NotPublished)) throw error;
    const summary =
      error.status === "withheld"
        ? `${wording.notPublished}: ${error.message}`
        : `${wording.delivery} failed: ${error.message}`;
    await record(error.status, summary, { cause: error.cause, reason: error.message });
    return note(error.status, { cause: error.cause, reason: error.message });
  }
}

async function withGitHubFailures<T>(deliver: () => Promise<T>): Promise<T> {
  try {
    return await deliver();
  } catch (error) {
    if (error instanceof GitHubAccessDenied) {
      throw failed(
        "permission",
        "the App installation cannot reach the pull request (not installed, not selected or too few permissions)",
      );
    }
    if (error instanceof GitHubAppRejected) {
      throw failed("config", `bridge misconfigured: ${error.message}`);
    }
    throw error;
  }
}

interface DeliveryAttempt {
  attempt: number;
  startedAt: number;
  unavailable?: PublicationRecord;
  final?: PublicationRecord;
}

function deliveryHistory(
  replies: readonly MessageView[],
  publisher: string,
  epoch: number,
): { published?: PublicationRecord; attempts: DeliveryAttempt[] } {
  const attempts = new Map<number, DeliveryAttempt>();
  let published: PublicationRecord | undefined;
  for (const reply of replies) {
    if (reply.by.actor !== publisher) continue;
    const entry = publicationRecordOf(reply);
    if (!entry || entry.completionEpoch !== epoch) continue;
    if (entry.status === "published") published ??= entry;
    const number = entry.delivery?.attempt ?? 1;
    const attempt = attempts.get(number) ?? {
      attempt: number,
      startedAt: Date.parse(reply.createdAt),
    };
    if (entry.status === "pending" && entry.cause === "unavailable") attempt.unavailable = entry;
    else if (entry.status !== "pending") attempt.final = entry;
    attempts.set(number, attempt);
  }
  return {
    ...(published ? { published } : {}),
    attempts: [...attempts.values()].sort((a, b) => a.attempt - b.attempt),
  };
}

async function holdsAttempt(
  board: Board,
  taskId: string,
  id: string,
  text: string,
  run: string,
): Promise<boolean> {
  try {
    const written = await board.reply(taskId, { text, noSync: true, id });
    return publicationRecordOf(written)?.delivery?.run === run;
  } catch (error) {
    if (error instanceof BoardError && error.code === "duplicate_id") return false;
    throw error;
  }
}

function configOf<Result extends AgentResult, Report extends BoundReport>(
  kind: PublicationKindSpec<Result, Report>,
  context: PublicationOptions,
): BridgeConfig {
  let config: BridgeConfig;
  try {
    config = context.config();
  } catch (error) {
    if (error instanceof BridgeConfigError) {
      throw failed("config", `bridge misconfigured: ${error.message}`);
    }
    throw error;
  }
  if (config.boardChannel !== context.channel) {
    throw failed(
      "config",
      "bridge misconfigured: BOARD_CHANNEL differs from the watcher's channel",
    );
  }
  if (!kind.agent.actor(config)) {
    throw failed("config", `bridge misconfigured: ${kind.agent.setting} is not set`);
  }
  return config;
}

async function acceptedResult<Result extends AgentResult, Report extends BoundReport>(
  kind: PublicationKindSpec<Result, Report>,
  completion: TaskCompletion,
  root: MessageView,
  replies: readonly MessageView[],
  config: BridgeConfig,
  board: Board,
): Promise<AcceptedResult<Result, Report>> {
  const { role } = kind.agent;
  const agent = kind.agent.actor(config);
  if (completion.completedBy === null) {
    throw withheld(
      "authority",
      "Board's feed no longer shows who completed the task (it keeps 30 days)",
    );
  }
  if (completion.completedBy !== agent) {
    throw withheld(
      "authority",
      `completed by ${completion.completedBy}, not the authorized ${role}`,
    );
  }
  let request: ReviewRequest;
  try {
    request = parseReviewTaskText(root.text);
  } catch {
    throw withheld("authority", "the task carries no valid review request");
  }
  const enabled = isRepositoryEnabled(config.allowedRepositories, request.repository.fullName);
  if (!enabled) {
    throw withheld("authority", `${request.repository.fullName} is not an enabled repository`);
  }
  let result: Result;
  try {
    result = kind.parseResult(completion.result ?? "");
  } catch {
    throw withheld("report", `the completion result names no accepted ${kind.reportName}`);
  }
  const reply = replies.find((message) => message.id === result.report.message);
  if (!reply || reply.by.actor !== agent) {
    throw withheld("authority", `the named report is not a reply the ${role} wrote in this task`);
  }
  if (!reply.attachments?.some((file) => file.id === result.report.attachment)) {
    throw withheld("report", "the named reply does not carry the named report attachment");
  }
  const download = await board.download(result.report.attachment);
  if (!download.ok) {
    throw withheld("report", `the report attachment could not be read (${download.status})`);
  }
  const bytes = new Uint8Array(await download.arrayBuffer());
  if (createHash("sha256").update(bytes).digest("hex") !== result.report.sha256) {
    throw withheld("report", "the report attachment does not match its recorded digest");
  }
  let report: Report;
  try {
    report = kind.parseReport(JSON.parse(new TextDecoder().decode(bytes)));
  } catch {
    throw withheld(
      "report",
      `the report attachment does not satisfy the ${kind.reportName} contract`,
    );
  }
  const { binding } = report;
  const bound =
    binding.taskId === completion.taskId &&
    binding.attemptId === result.attemptId &&
    (kind.matchesResult?.(report, result) ?? true) &&
    binding.requestId === request.requestId &&
    binding.repository.id === request.repository.id &&
    binding.repository.fullName === request.repository.fullName &&
    binding.pullRequest.number === request.pullRequest.number &&
    binding.pullRequest.headSha === request.pullRequest.head.sha &&
    binding.pullRequest.baseSha === request.pullRequest.base.sha &&
    root.labels.head === request.pullRequest.head.sha;
  if (!bound) {
    throw withheld("authority", "the report is bound to another task, attempt or PR snapshot");
  }
  return { request, result, report };
}
