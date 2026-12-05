import { attemptRecords } from "@access-guild/agent-runtime/attempt-records";
import { z } from "zod";
import type { RepositorySnapshot } from "../repository-snapshot.ts";
import type { RetrievedRequirements } from "../requirements/requirement-sources.ts";
import { type RepositoryWorkspace, repositoryWorkspace } from "./repository-workspace.ts";

const repositorySnapshot = z.object({
  attemptId: z.string(),
  repository: z.object({ id: z.number(), fullName: z.string() }),
  pullRequest: z.object({ number: z.number() }),
  gitDir: z.string(),
  baseRef: z.string(),
  baseSha: z.string(),
  headSha: z.string(),
  mergeBase: z.string(),
  ci: z
    .object({
      source: z.string(),
      summary: z.string(),
      checks: z.array(
        z.object({ name: z.string(), status: z.string(), conclusion: z.string().nullable() }),
      ),
    })
    .nullable(),
  ciUnavailable: z.string().exactOptional(),
});

const retrievedRequirements = z.object({
  sources: z.array(
    z.object({
      id: z.string(),
      kind: z.enum(["issue", "link"]),
      url: z.string(),
      status: z.enum(["retrieved", "inaccessible"]),
      detail: z.string().optional(),
      version: z
        .object({
          retrievedAt: z.string(),
          sha256: z.string(),
          bytes: z.number(),
          truncated: z.boolean(),
          revision: z.string().optional(),
          title: z.string().optional(),
          resolvedUrl: z.string().optional(),
        })
        .optional(),
      text: z.string().exactOptional(),
    }),
  ),
  description: z
    .discriminatedUnion("status", [
      z.object({
        status: z.literal("retrieved"),
        title: z.string(),
        text: z.string(),
        updatedAt: z.string(),
        sha256: z.string(),
      }),
      z.object({ status: z.literal("unavailable"), detail: z.string() }),
    ])
    .exactOptional(),
});

export function snapshotStore(root: string) {
  const records = attemptRecords<RepositorySnapshot>(root, ".json", repositorySnapshot);
  return {
    save: (snapshot: RepositorySnapshot) => records.save(snapshot.attemptId, snapshot),
    load: (attemptId: string | null | undefined) => records.load(attemptId),
  };
}

export function requirementStore(root: string) {
  return attemptRecords<RetrievedRequirements>(root, ".requirements.json", retrievedRequirements);
}

export function attemptWorkspace(root: string): RepositoryWorkspace {
  return repositoryWorkspace(root, snapshotStore(root));
}
