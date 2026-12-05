import { z } from "zod";

export const REVIEW_REQUEST_SCHEMA = "access-guild.review-request/v1";

export const MAX_REQUIREMENT_REFERENCES = 10;
const MAX_URL_LENGTH = 500;

const commitSha = z.string().regex(/^[0-9a-f]{40}$|^[0-9a-f]{64}$/, "full commit SHA");
const positiveId = z.number().int().positive();
const httpsUrl = z
  .url({ protocol: /^https?$/ })
  .max(MAX_URL_LENGTH)
  .refine((url) => !/[\s`]/.test(url), "URL without whitespace or backticks");
const repositoryFullName = z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/);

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

export const reviewTrigger = z.object({ kind: z.literal("automatic") }).strict();

export const reviewRequest = z
  .object({
    schema: z.literal(REVIEW_REQUEST_SCHEMA),
    requestId: z.string().min(1).max(200),
    trigger: reviewTrigger,
    source: z
      .object({
        kind: z.literal("github-webhook"),
        event: z.literal("pull_request"),
        action: z.string().min(1).max(64),
        deliveryId: z.string().min(1).max(100),
        installationId: positiveId,
        receivedAt: z.iso.datetime(),
      })
      .strict(),
    repository: z.object({ id: positiveId, fullName: repositoryFullName, url: httpsUrl }).strict(),
    pullRequest: z
      .object({
        number: positiveId,
        url: httpsUrl,
        head: z
          .object({
            sha: commitSha,
            ref: z.string().min(1).max(255),
            repositoryFullName: repositoryFullName.nullable(),
          })
          .strict(),
        base: z.object({ sha: commitSha, ref: z.string().min(1).max(255) }).strict(),
        fromFork: z.boolean(),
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

export function formatReviewTaskText(request: ReviewRequest): string {
  const valid = reviewRequest.parse(request);
  const { pullRequest: pr } = valid;
  const { source } = valid;
  const origin = `${source.event}.${source.action}`;
  const summary = `Review ${valid.repository.fullName}#${pr.number} at ${pr.head.sha.slice(0, 12)} (${valid.trigger.kind}, ${origin})`;
  return `${summary}\n\n${pr.url}\n\n${FENCE}\n${JSON.stringify(valid, null, 2)}\n\`\`\``;
}

export function parseReviewTaskText(text: string): ReviewRequest {
  const match = text.match(/^```review-request\n([\s\S]*?)\n```$/m);
  if (!match?.[1]) throw new Error("Task text carries no review request block.");
  return reviewRequest.parse(JSON.parse(match[1]));
}
