import { z } from "zod";

/**
 * The review request exchanged through a Board review task: the GitHub bridge writes it, a
 * reviewer validates it before claiming work. It pins what to review; it carries no PR text,
 * credentials or instructions. Fields are only ever added in a compatible way; an incompatible
 * change is a new schema version.
 */
export const REVIEW_REQUEST_SCHEMA = "access-guild.review-request/v1";

/** Bounds keep the task within Board's message limit whatever a PR body links. */
export const MAX_REQUIREMENT_REFERENCES = 10;
const MAX_URL_LENGTH = 500;

const commitSha = z.string().regex(/^[0-9a-f]{40}$|^[0-9a-f]{64}$/, "full commit SHA");
const positiveId = z.number().int().positive();
const httpsUrl = z
  .url({ protocol: /^https?$/ })
  .max(MAX_URL_LENGTH)
  .refine((url) => !/[\s`]/.test(url), "URL without whitespace or backticks");
const repositoryFullName = z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/);

/**
 * A requirement source the PR identifies. References are preserved, never fetched here: an
 * inaccessible one is disclosed by review analysis, it does not block admission.
 */
export const requirementReference = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("issue"),
      repository: repositoryFullName,
      number: positiveId,
      url: httpsUrl,
    })
    .strict(),
  z.object({ kind: z.literal("link"), url: httpsUrl }).strict(),
]);

/**
 * Why the review was requested. Automatic requests follow PR events. A manual request is an
 * authorized `@reviewer review` command in the PR conversation: it records the command comment,
 * the GitHub account that wrote it and how that account was authorized, never the comment text.
 */
export const reviewTrigger = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("automatic") }).strict(),
  z
    .object({
      kind: z.literal("manual"),
      commentId: positiveId,
      commentUrl: httpsUrl,
      requestedBy: z.object({ login: z.string().min(1).max(100), id: positiveId }).strict(),
      authorization: z.discriminatedUnion("kind", [
        /** The caller's repository role as GitHub reported it at admission; write or higher. */
        z
          .object({ kind: z.literal("repository-permission"), role: z.string().min(1).max(100) })
          .strict(),
        /** The caller is automation the bridge's trusted configuration allowlists. */
        z.object({ kind: z.literal("automation-allowlist") }).strict(),
      ]),
    })
    .strict(),
]);

export const reviewRequest = z
  .object({
    schema: z.literal(REVIEW_REQUEST_SCHEMA),
    /**
     * Stable identity of this request, also the Board idempotency key. Automatic requests are
     * keyed by repository, PR and head, so every delivery describing the same snapshot maps to
     * one task. Manual requests are keyed by their command comment, so a replayed command maps
     * to its task and each new command is a fresh request, even at an unchanged head.
     */
    requestId: z.string().min(1).max(200),
    trigger: reviewTrigger,
    /** Where admission came from, for tracing; never authority on its own. */
    source: z.discriminatedUnion("kind", [
      z
        .object({
          kind: z.literal("github-webhook"),
          event: z.enum(["pull_request", "issue_comment"]),
          action: z.string().min(1).max(64),
          deliveryId: z.string().min(1).max(100),
          installationId: positiveId,
          receivedAt: z.iso.datetime(),
        })
        .strict(),
      /**
       * A reconciliation run found the PR's current head without its automatic request, for
       * example after a missed delivery: on the deployment's schedule or invoked by the operator.
       */
      z
        .object({
          kind: z.literal("github-reconciliation"),
          run: z.enum(["scheduled", "operator"]),
          runId: z.string().min(1).max(100),
          installationId: positiveId,
          receivedAt: z.iso.datetime(),
        })
        .strict(),
    ]),
    /** The base repository the PR targets; the App's installation is scoped to it. */
    repository: z.object({ id: positiveId, fullName: repositoryFullName, url: httpsUrl }).strict(),
    pullRequest: z
      .object({
        number: positiveId,
        url: httpsUrl,
        head: z
          .object({
            sha: commitSha,
            ref: z.string().min(1).max(255),
            /** Null when the head repository was deleted. */
            repositoryFullName: repositoryFullName.nullable(),
          })
          .strict(),
        base: z.object({ sha: commitSha, ref: z.string().min(1).max(255) }).strict(),
        fromFork: z.boolean(),
        /** Base-repository ref that fetches the head, including from forks. */
        checkoutRef: z.string().regex(/^refs\/pull\/\d+\/head$/),
      })
      .strict(),
    requirements: z.array(requirementReference).max(MAX_REQUIREMENT_REFERENCES),
  })
  .strict();

export type ReviewRequest = z.infer<typeof reviewRequest>;
export type RequirementReference = z.infer<typeof requirementReference>;
export type ReviewTrigger = z.infer<typeof reviewTrigger>;

const FENCE = "```review-request";

/**
 * The review task's text: a one-line summary for people, then the validated request in a
 * fenced block for agents. The summary is derived from the request only, never from PR text.
 */
export function formatReviewTaskText(request: ReviewRequest): string {
  const valid = reviewRequest.parse(request);
  const { pullRequest: pr } = valid;
  const { source } = valid;
  const origin =
    source.kind === "github-webhook"
      ? `${source.event}.${source.action}`
      : `reconciliation.${source.run}`;
  const summary = `Review ${valid.repository.fullName}#${pr.number} at ${pr.head.sha.slice(0, 12)} (${valid.trigger.kind}, ${origin})`;
  return `${summary}\n\n${pr.url}\n\n${FENCE}\n${JSON.stringify(valid, null, 2)}\n\`\`\``;
}

/** Reads and validates the request from a review task's text; throws when there is none. */
export function parseReviewTaskText(text: string): ReviewRequest {
  const match = text.match(/^```review-request\n([\s\S]*?)\n```$/m);
  if (!match?.[1]) throw new Error("Task text carries no review request block.");
  return reviewRequest.parse(JSON.parse(match[1]));
}
