import { describe, expect, it } from "vitest";
import { REVIEW_REQUEST_SCHEMA, type ReviewRequest, reviewRequest } from "./review-request.ts";

const HEAD = "1".repeat(40);
const webhookSource = {
  kind: "github-webhook",
  event: "pull_request",
  action: "opened",
  deliveryId: "72d3162e-cc78-11e3-81ab-4c9367dc0958",
  installationId: 3,
  receivedAt: "2026-11-23T10:00:00.000Z",
} as const;
const request: ReviewRequest = {
  schema: REVIEW_REQUEST_SCHEMA,
  requestId: `github:1:pr:2:head:${HEAD}:automatic`,
  trigger: { kind: "automatic" },
  source: webhookSource,
  repository: { id: 1, fullName: "acme/web", url: "https://github.com/acme/web" },
  pullRequest: {
    number: 2,
    url: "https://github.com/acme/web/pull/2",
    head: { sha: HEAD, ref: "feature", repositoryFullName: "contributor/web" },
    base: { sha: "2".repeat(40), ref: "main" },
    fromFork: true,
    checkoutRef: "refs/pull/2/head",
  },
  requirements: [{ kind: "link", url: "https://docs.acme.dev/spec.md" }],
};

describe("review request carried by a pull request task", () => {
  it("reads back exactly what the hub stored", () => {
    expect(reviewRequest.parse(JSON.parse(JSON.stringify(request)))).toEqual(request);
  });

  it("refuses a trigger other than automatic", () => {
    const manual = {
      ...request,
      trigger: { kind: "manual", commentId: 7001 },
    };

    expect(() => reviewRequest.parse(manual)).toThrow();
  });

  it.each([
    ["an extra field such as a token", { ...request, token: "ghs_x" }],
    [
      "an abbreviated head SHA",
      {
        ...request,
        pullRequest: {
          ...request.pullRequest,
          head: { ...request.pullRequest.head, sha: "abc123" },
        },
      },
    ],
    [
      "a non-HTTP requirement link",
      { ...request, requirements: [{ kind: "link", url: "file:///etc/passwd" }] },
    ],
    ["an unknown schema version", { ...request, schema: "access-guild.review-request/v0" }],
  ])("refuses a request with %s", (_label, invalid) => {
    expect(() => reviewRequest.parse(invalid)).toThrow();
  });
});
