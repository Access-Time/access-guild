import {
  formatReviewTaskText,
  REVIEW_REQUEST_SCHEMA,
  type ReviewRequest,
  type ReviewTrigger,
} from "@access-guild/contracts";
import { type Board, BoardError, type MessageView, type NewTaskOptions } from "@vercel/board";
import { z } from "zod";
import {
  GitHubAccessDenied,
  GitHubApp,
  GitHubAppRejected,
  GitHubUnavailable,
  type PullRequestState,
} from "./github-app.ts";
import {
  type CommentDelivery,
  commentDelivery,
  hasReviewCommand,
  MANUAL_TOKEN_PERMISSIONS,
  manualTrigger,
  postedByThisApp,
} from "./manual-review.ts";
import { requirementReferences } from "./requirements.ts";
import { verifyWebhookSignature } from "./signature.ts";
import { type SupersessionBoard, supersedeObsoleteTasks } from "./supersession.ts";

/** Settings read per delivery, so rotated secrets apply without keeping them in module state. */
export interface BridgeConfig {
  webhookSecret: string;
  appId: string;
  privateKey: string;
  /** `owner/name` of repositories the factory reviews; compared case-insensitively. */
  allowedRepositories: readonly string[];
  reviewChannel: string;
  githubApiUrl: string;
  /**
   * GitHub logins of automation that may request a manual re-review without a repository role,
   * compared case-insensitively. Trusted configuration only; empty by default.
   */
  automationAllowlist?: readonly string[];
}

/**
 * The part of a Board handle admission uses: a handle acting as the bridge producer profile,
 * which creates review tasks and supersedes the ones it made for obsolete heads.
 */
export type ReviewTaskBoard = SupersessionBoard &
  Pick<Board, "me"> & {
    tasks: Pick<Board["tasks"], "list" | "cancel"> & {
      create(channel: string, input: NewTaskOptions): Promise<{ task: MessageView }>;
    };
  };

export interface BridgeOptions {
  /** Throws a `BridgeConfigError` naming what is missing; never echoes values. */
  config: () => BridgeConfig;
  board: ReviewTaskBoard;
  /** Whole-delivery budget, below GitHub's 10 s response deadline. */
  deadlineMs?: number;
  githubFetch?: typeof fetch;
  log?: (entry: Record<string, unknown>) => void;
}

export class BridgeConfigError extends Error {}

/** Payloads GitHub delivers are at most 25 MB; PR events are far smaller. */
const MAX_BODY_BYTES = 5 * 1024 * 1024;
const DEFAULT_DEADLINE_MS = 8_000;

const pullRequestDelivery = z.object({
  action: z.string(),
  number: z.number().int().positive(),
  repository: z.object({
    id: z.number().int().positive(),
    full_name: z.string(),
    html_url: z.string(),
  }),
  installation: z.object({ id: z.number().int().positive() }),
});

/**
 * `pull_request` actions after which the PR may need review of its current head. Each only
 * prompts a read of current PR state; the delivery's own copy of the PR is never trusted.
 */
const ADMITTING_ACTIONS = new Set(["opened", "reopened", "ready_for_review", "synchronize"]);

type Outcome = "admitted" | "superseded" | "ignored" | "rejected" | "failed";

function answer(status: number, outcome: Outcome, details: Record<string, unknown>): Response {
  return Response.json({ outcome, ...details }, { status });
}

class DeadlineExceeded extends Error {}

function withinDeadline<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const expire = () => reject(new DeadlineExceeded("admission deadline exceeded"));
    if (signal.aborted) return expire();
    signal.addEventListener("abort", expire, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", expire));
  });
}

/** Board idempotency key for an automatic review of one PR snapshot. */
function automaticRequestId(repositoryId: number, pr: number, headSha: string): string {
  return `github:${repositoryId}:pr:${pr}:head:${headSha}:automatic`;
}

/**
 * Board idempotency key for a manual re-review: one per command comment, so a replayed command
 * finds its task, even after the head moved, and every new command is a fresh request.
 */
function manualRequestId(repositoryId: number, pr: number, commentId: number): string {
  return `github:${repositoryId}:pr:${pr}:manual:${commentId}`;
}

/** What an authenticated delivery asks the bridge to consider, before GitHub is consulted. */
interface Intake {
  event: "pull_request" | "issue_comment";
  action: string;
  number: number;
  repository: { id: number; full_name: string; html_url: string };
  installationId: number;
  /** A manual review command whose author is still to be authorized. */
  command?: CommentDelivery["comment"];
}

/** A delivery the bridge answers without admitting work. */
interface Decision {
  status: number;
  outcome: Outcome;
  reason: string;
}

function pullRequestIntake(json: unknown): Intake | Decision {
  const parsed = pullRequestDelivery.safeParse(json);
  if (!parsed.success) {
    return { status: 400, outcome: "rejected", reason: "malformed pull_request payload" };
  }
  const payload = parsed.data;
  if (!ADMITTING_ACTIONS.has(payload.action)) {
    return { status: 200, outcome: "ignored", reason: `action ${payload.action} not handled` };
  }
  return {
    event: "pull_request",
    action: payload.action,
    number: payload.number,
    repository: payload.repository,
    installationId: payload.installation.id,
  };
}

/**
 * A PR conversation comment is a manual review request only when it is newly created, carries
 * the agreed command and was not posted through this bridge's own App; everything else is
 * ignored before any GitHub call. Edits and deletions never request a review.
 */
function commentIntake(json: unknown, config: BridgeConfig): Intake | Decision {
  const parsed = commentDelivery.safeParse(json);
  if (!parsed.success) {
    return { status: 400, outcome: "rejected", reason: "malformed issue_comment payload" };
  }
  const { action, issue, comment, repository, installation } = parsed.data;
  const ignore = (reason: string): Decision => ({ status: 200, outcome: "ignored", reason });
  if (action !== "created") return ignore(`comment ${action}: only new comments are commands`);
  if (!issue.pull_request) return ignore("comment is not on a pull request");
  if (!hasReviewCommand(comment.body ?? "")) return ignore("no review command");
  if (postedByThisApp(comment, config.appId)) return ignore("comment posted by this bridge");
  return {
    event: "issue_comment",
    action,
    number: issue.number,
    repository,
    installationId: installation.id,
    command: comment,
  };
}

/**
 * The bridge's webhook route: verifies the delivery, applies repository and installation
 * policy, reads current PR state, admits a review task for the current head to Board and
 * supersedes the PR's tasks for older heads. A 2xx is returned only after Board confirmed the
 * task and the supersession, or when nothing is to be admitted.
 */
export function createWebhookHandler(
  options: BridgeOptions,
): (request: Request) => Promise<Response> {
  const log = options.log ?? ((entry) => console.info(JSON.stringify(entry)));

  return async (request) => {
    const receivedAt = new Date();
    const deadline = AbortSignal.timeout(options.deadlineMs ?? DEFAULT_DEADLINE_MS);
    const deliveryId = request.headers.get("x-github-delivery") ?? "";
    const event = request.headers.get("x-github-event") ?? "";
    const finish = (status: number, outcome: Outcome, details: Record<string, unknown>) => {
      log({ deliveryId, event, status, outcome, ...details });
      return answer(status, outcome, details);
    };

    if (request.method !== "POST") return finish(405, "rejected", { reason: "method not allowed" });

    let config: BridgeConfig;
    try {
      config = options.config();
    } catch (error) {
      if (error instanceof BridgeConfigError) {
        return finish(500, "failed", { reason: `bridge misconfigured: ${error.message}` });
      }
      throw error;
    }

    const length = Number(request.headers.get("content-length") ?? 0);
    if (length > MAX_BODY_BYTES) return finish(413, "rejected", { reason: "payload too large" });
    const body = new Uint8Array(await request.arrayBuffer());
    if (body.byteLength > MAX_BODY_BYTES) {
      return finish(413, "rejected", { reason: "payload too large" });
    }
    if (
      !verifyWebhookSignature(
        body,
        request.headers.get("x-hub-signature-256"),
        config.webhookSecret,
      )
    ) {
      return finish(401, "rejected", { reason: "invalid signature" });
    }

    if (event === "ping") return finish(200, "ignored", { reason: "ping" });
    if (event !== "pull_request" && event !== "issue_comment") {
      return finish(200, "ignored", { reason: "event not handled" });
    }
    if (!/^[A-Za-z0-9-]{1,100}$/.test(deliveryId)) {
      return finish(400, "rejected", { reason: "missing delivery id" });
    }

    let json: unknown;
    try {
      json = JSON.parse(new TextDecoder().decode(body));
    } catch {
      return finish(400, "rejected", { reason: `malformed ${event} payload` });
    }
    const intake = event === "pull_request" ? pullRequestIntake(json) : commentIntake(json, config);
    if ("status" in intake) return finish(intake.status, intake.outcome, { reason: intake.reason });

    const repository = intake.repository;
    const allowed = config.allowedRepositories.some(
      (name) => name.toLowerCase() === repository.full_name.toLowerCase(),
    );
    if (!allowed) return finish(403, "rejected", { reason: "repository not enabled" });

    const github = new GitHubApp({
      apiUrl: config.githubApiUrl,
      appId: config.appId,
      privateKey: config.privateKey,
      signal: deadline,
      ...(options.githubFetch ? { fetch: options.githubFetch } : {}),
    });
    const githubFailure = (error: unknown, details: Record<string, unknown> = {}): Response => {
      if (error instanceof GitHubAccessDenied) {
        return finish(403, "rejected", {
          reason: "installation lacks access to the pull request",
          ...details,
        });
      }
      if (error instanceof GitHubAppRejected) {
        return finish(500, "failed", {
          reason: `bridge misconfigured: ${error.message}`,
          ...details,
        });
      }
      if (error instanceof GitHubUnavailable || deadline.aborted) {
        return finish(503, "failed", {
          reason: `GitHub unavailable (${error instanceof Error ? error.message : "deadline"}); retry the delivery`,
          ...details,
        });
      }
      throw error;
    };
    const boardFailure = (
      error: unknown,
      what: string,
      details: Record<string, unknown> = {},
    ): Response => {
      const reason = error instanceof DeadlineExceeded ? `${what} in time` : what;
      return finish(503, "failed", {
        reason: `${reason}; retry the delivery`,
        ...details,
        ...(error instanceof BoardError ? { boardError: error.code } : {}),
      });
    };

    const { command } = intake;
    let token: string;
    let trigger: ReviewTrigger = { kind: "automatic" };
    let pr: PullRequestState;
    try {
      token = await github.installationToken(
        intake.installationId,
        repository.id,
        command ? MANUAL_TOKEN_PERMISSIONS : undefined,
      );
      if (command) {
        const manual = await manualTrigger(
          github,
          token,
          repository.full_name,
          command,
          config.automationAllowlist ?? [],
        );
        if (!manual) {
          return finish(403, "rejected", {
            reason:
              "caller may not request a review: needs write access or the automation allowlist",
            caller: command.user.login,
          });
        }
        trigger = manual;
      }
      pr = await github.pullRequest(token, repository.full_name, intake.number);
    } catch (error) {
      return githubFailure(error);
    }
    if (pr.base.repositoryId !== repository.id) {
      return finish(403, "rejected", { reason: "pull request does not target this repository" });
    }
    if (pr.state !== "open") return finish(200, "ignored", { reason: "pull request not open" });

    let admitted: { task: MessageView; requestId: string } | undefined;
    if (!pr.draft) {
      const request_: ReviewRequest = {
        schema: REVIEW_REQUEST_SCHEMA,
        requestId:
          trigger.kind === "manual"
            ? manualRequestId(repository.id, pr.number, trigger.commentId)
            : automaticRequestId(repository.id, pr.number, pr.head.sha),
        trigger,
        source: {
          kind: "github-webhook",
          event: intake.event,
          action: intake.action,
          deliveryId,
          installationId: intake.installationId,
          receivedAt: receivedAt.toISOString(),
        },
        repository: {
          id: repository.id,
          fullName: repository.full_name,
          url: repository.html_url,
        },
        pullRequest: {
          number: pr.number,
          url: pr.url,
          head: {
            sha: pr.head.sha,
            ref: pr.head.ref,
            repositoryFullName: pr.head.repositoryFullName,
          },
          base: { sha: pr.base.sha, ref: pr.base.ref },
          fromFork: pr.head.repositoryId !== repository.id,
          checkoutRef: `refs/pull/${pr.number}/head`,
        },
        requirements: requirementReferences(pr.body, repository.full_name),
      };

      const labels = {
        kind: "review",
        repository: request_.repository.fullName,
        pr: String(request_.pullRequest.number),
        head: request_.pullRequest.head.sha,
        trigger: request_.trigger.kind,
      };
      let text: string;
      try {
        text = formatReviewTaskText(request_);
      } catch {
        // Validated at the exchange: never admit a request reviewers could not read.
        return finish(500, "failed", { reason: "could not form a valid review request" });
      }
      try {
        const { task } = await withinDeadline(
          options.board.tasks.create(config.reviewChannel, {
            text,
            labels,
            id: request_.requestId,
            noSync: true,
          }),
          deadline,
        );
        admitted = { task, requestId: request_.requestId };
      } catch (error) {
        return boardFailure(error, "Board did not confirm the task", {
          requestId: request_.requestId,
        });
      }
    }

    // A new head makes the PR's tasks for other heads obsolete, whatever this delivery's action
    // or trigger: a manual review is pinned to its head like an automatic one.
    let supersession: { head: string | null; superseded: string[] };
    try {
      supersession = await withinDeadline(
        (async () =>
          supersedeObsoleteTasks(
            options.board,
            {
              channel: config.reviewChannel,
              repository: repository.full_name,
              pr: pr.number,
              producerActor: admitted?.task.task?.by ?? (await options.board.me()).actor,
            },
            async () => {
              const now = await github.pullRequest(token, repository.full_name, pr.number);
              return now.state === "open" ? now.head.sha : null;
            },
            admitted?.task,
          ))(),
        deadline,
      );
    } catch (error) {
      const admission = admitted
        ? { taskId: admitted.task.id, requestId: admitted.requestId }
        : undefined;
      if (error instanceof DeadlineExceeded || error instanceof BoardError) {
        return boardFailure(error, "Board did not record superseded work", admission);
      }
      return githubFailure(error, admission);
    }
    const superseded = supersession.superseded;

    if (!admitted) {
      return finish(200, "ignored", { reason: "draft deferred until ready", superseded });
    }
    const { task, requestId } = admitted;
    if (superseded.includes(task.id)) {
      // The head moved while this delivery ran; the delivery for the newer head admits it.
      return finish(200, "superseded", {
        taskId: task.id,
        requestId,
        supersededBy: supersession.head,
      });
    }
    if (task.task?.state === "canceled") {
      // A replay finds the original task as it is; Board never reopens a canceled task.
      return finish(200, "ignored", {
        reason:
          trigger.kind === "manual"
            ? "this command's review was canceled earlier; a new command can request another"
            : "automatic review of this head was canceled earlier; a manual re-review can request it again",
        taskId: task.id,
        requestId,
      });
    }
    return finish(202, "admitted", { taskId: task.id, requestId, superseded });
  };
}
