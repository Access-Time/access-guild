import { z } from "zod";

const commitSha = z.string().regex(/^[0-9a-f]{40}$|^[0-9a-f]{64}$/, "full commit SHA");
const positiveId = z.number().int().positive();
const text = (max: number) => z.string().trim().min(1).max(max);

export const externalEvidence = z
  .object({ kind: z.literal("ci"), source: text(500), summary: text(4000) })
  .strict();

export const reportBinding = z
  .object({
    taskId: text(100),
    attemptId: text(128),
    requestId: text(200),
    repository: z.object({ id: positiveId, fullName: text(200) }).strict(),
    pullRequest: z.object({ number: positiveId, headSha: commitSha, baseSha: commitSha }).strict(),
  })
  .strict();

export type ReportBinding = z.infer<typeof reportBinding>;
