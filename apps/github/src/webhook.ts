import {
  formatReviewTaskText,
  REVIEW_REQUEST_SCHEMA,
  type ReviewRequest,
} from "@access-guild/contracts";
import { BoardError, type MessageView, type NewTaskOptions } from "@vercel/board";
import { z } from "zod";
import {
  GitHubAccessDenied,
  GitHubApp,
  GitHubAppRejected,
  GitHubUnavailable,
} from "./github-app.ts";
import { requirementReferences } from "./requirements.ts";
import { verifyWebhookSignature } from "./signature.ts";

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

/** The part of a Board handle admission uses: a handle acting as the bridge producer profile. */
export interface ReviewTaskBoard {
  tasks: {
    create(channel: string, input: NewTaskOptions): Promise<{ task: MessageView }>;
  };
}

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

type Outcome = "admitted" | "ignored" | "rejected" | "failed";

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
 * policy, reads current PR state and admits a review task to Board. A 2xx is returned only
 * after Board confirmed the task, or when nothing is to be admitted.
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
    if (payload.action !== "opened") {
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
    let request_: ReviewRequest;
    try {
      const token = await github.installationToken(payload.installation.id, repository.id);
      const pr = await github.pullRequest(token, repository.full_name, payload.number);
      if (pr.base.repositoryId !== repository.id) {
        return finish(403, "rejected", { reason: "pull request does not target this repository" });
      }
      if (pr.state !== "open") return finish(200, "ignored", { reason: "pull request not open" });
      if (pr.draft) return finish(200, "ignored", { reason: "draft deferred until ready" });
      request_ = {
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
    } catch (error) {
      if (error instanceof GitHubAccessDenied) {
        return finish(403, "rejected", { reason: "installation lacks access to the pull request" });
      }
      if (error instanceof GitHubAppRejected) {
        return finish(500, "failed", { reason: `bridge misconfigured: ${error.message}` });
      }
      if (error instanceof GitHubUnavailable || deadline.aborted) {
        return finish(503, "failed", {
          reason: `GitHub unavailable (${error instanceof Error ? error.message : "deadline"}); retry the delivery`,
        });
      }
      throw error;
    }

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
      return finish(202, "admitted", { taskId: task.id, requestId: request_.requestId });
    } catch (error) {
      const reason =
        error instanceof DeadlineExceeded
          ? "Board did not confirm the task in time"
          : "Board did not confirm the task";
      return finish(503, "failed", {
        reason: `${reason}; retry the delivery`,
        requestId: request_.requestId,
        ...(error instanceof BoardError ? { boardError: error.code } : {}),
      });
    }
  };
}
