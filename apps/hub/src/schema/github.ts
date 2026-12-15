import { GITHUB_PULL_REQUEST } from "@access-guild/contracts/subjects/github-pull-request";
import { v } from "convex/values";

const requirementReference = v.union(
  v.object({
    kind: v.literal("issue"),
    repository: v.string(),
    number: v.number(),
    url: v.string(),
  }),
  v.object({ kind: v.literal("link"), url: v.string() }),
);

export const gitHubPullRequest = v.object({
  source: v.literal(GITHUB_PULL_REQUEST),
  webhook: v.object({
    event: v.union(v.literal("pull_request"), v.literal("issue_comment")),
    action: v.string(),
    deliveryId: v.string(),
    installationId: v.number(),
    receivedAt: v.string(),
  }),
  repository: v.object({ id: v.number(), fullName: v.string(), url: v.string() }),
  pullRequest: v.object({
    number: v.number(),
    url: v.string(),
    head: v.object({
      sha: v.string(),
      ref: v.string(),
      repositoryFullName: v.union(v.string(), v.null()),
    }),
    base: v.object({ sha: v.string(), ref: v.string() }),
    fromFork: v.boolean(),
    checkoutRef: v.string(),
  }),
  description: v.optional(v.object({ title: v.string(), body: v.string() })),
  spec: v.optional(v.string()),
  requirements: v.optional(v.array(requirementReference)),
});

export const gitHubDelivered = v.union(
  v.object({
    review: v.object({
      id: v.number(),
      url: v.string(),
      commitId: v.string(),
      inlineComments: v.number(),
      summaryOnlyFindings: v.number(),
    }),
  }),
  v.object({
    walkthrough: v.object({ commentId: v.number(), url: v.string(), updated: v.boolean() }),
  }),
);
