import { z } from "zod";

export const GITHUB_PULL_REQUEST = "github-pull-request";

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

export const gitHubPullRequest = z
  .object({
    source: z.literal(GITHUB_PULL_REQUEST),
    webhook: z
      .object({
        event: z.enum(["pull_request", "issue_comment"]),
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
    description: z.object({ title: z.string(), body: z.string() }).strict().exactOptional(),
    spec: z.string().min(1).exactOptional(),
  })
  .strict();

export type GitHubPullRequest = z.infer<typeof gitHubPullRequest>;
export type RequirementReference = z.infer<typeof requirementReference>;
