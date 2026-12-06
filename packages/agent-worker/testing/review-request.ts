import { REVIEW_REQUEST_SCHEMA, type ReviewRequest } from "@access-guild/contracts";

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
