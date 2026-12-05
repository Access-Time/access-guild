import {
  formatReviewTaskText,
  REVIEW_REQUEST_SCHEMA,
  type ReviewRequest,
} from "@access-guild/contracts";
import type { Board } from "@vercel/board";

let sequence = 0;

export function reviewRequest(
  overrides: { head?: string; number?: number; kind?: string } = {},
): ReviewRequest {
  sequence += 1;
  const head = overrides.head ?? sequence.toString(16).padStart(40, "a");
  const number = overrides.number ?? sequence;
  return {
    schema: REVIEW_REQUEST_SCHEMA,
    requestId: `github:1:pr:${number}:head:${head}:automatic${overrides.kind && overrides.kind !== "review" ? `:${overrides.kind}` : ""}`,
    trigger: { kind: "automatic" },
    source: {
      kind: "github-webhook",
      event: "pull_request",
      action: "opened",
      deliveryId: `delivery-${sequence}`,
      installationId: 3,
      receivedAt: "2026-11-23T10:00:00.000Z",
    },
    repository: { id: 1, fullName: "acme/web", url: "https://github.com/acme/web" },
    pullRequest: {
      number,
      url: `https://github.com/acme/web/pull/${number}`,
      head: { sha: head, ref: "feature", repositoryFullName: "acme/web" },
      base: { sha: "b".repeat(40), ref: "main" },
      fromFork: false,
      checkoutRef: `refs/pull/${number}/head`,
    },
    requirements: [],
  };
}

export async function admitPullRequestTask(
  producer: Board,
  kind: string,
  request: ReviewRequest = reviewRequest({ kind }),
  channel = "review",
): Promise<{ id: string; request: ReviewRequest }> {
  const { task } = await producer.tasks.create(channel, {
    text: formatReviewTaskText(request),
    labels: {
      kind,
      repository: request.repository.fullName,
      pr: String(request.pullRequest.number),
      head: request.pullRequest.head.sha,
      trigger: request.trigger.kind,
    },
    id: request.requestId,
    noSync: true,
  });
  return { id: task.id, request };
}
