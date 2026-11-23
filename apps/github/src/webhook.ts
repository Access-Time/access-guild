import {
  formatReviewTaskText,
  REVIEW_REQUEST_SCHEMA,
  type ReviewRequest,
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
    if (event !== "pull_request") return finish(200, "ignored", { reason: "event not handled" });
    if (!/^[A-Za-z0-9-]{1,100}$/.test(deliveryId)) {
      return finish(400, "rejected", { reason: "missing delivery id" });
    }

    let payload: z.infer<typeof pullRequestDelivery>;
    try {
      payload = pullRequestDelivery.parse(JSON.parse(new TextDecoder().decode(body)));
    } catch {
      return finish(400, "rejected", { reason: "malformed pull_request payload" });
    }
    if (!ADMITTING_ACTIONS.has(payload.action)) {
      return finish(200, "ignored", { reason: `action ${payload.action} not handled` });
    }

    const repository = payload.repository;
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

    let token: string;
    let pr: PullRequestState;
    try {
      token = await github.installationToken(payload.installation.id, repository.id);
      pr = await github.pullRequest(token, repository.full_name, payload.number);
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
        requestId: automaticRequestId(repository.id, pr.number, pr.head.sha),
        trigger: { kind: "automatic" },
        source: {
          kind: "github-webhook",
          event: "pull_request",
          action: payload.action,
          deliveryId,
          installationId: payload.installation.id,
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

    // A new head makes the PR's tasks for other heads obsolete, whatever this delivery's action.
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
      return finish(200, "ignored", {
        reason:
          "automatic review of this head was canceled earlier; a manual re-review can request it again",
        taskId: task.id,
        requestId,
      });
    }
    return finish(202, "admitted", { taskId: task.id, requestId, superseded });
  };
}
