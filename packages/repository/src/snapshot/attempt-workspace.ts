import { attemptRecords } from "@access-guild/agent-runtime/attempt-records";
import { z } from "zod";
import type { RepositorySnapshot } from "../repository-snapshot.ts";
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

const attemptRequirements = z.object({
  description: z.object({ title: z.string(), body: z.string() }).exactOptional(),
  spec: z.string().exactOptional(),
});

export type AttemptRequirements = z.infer<typeof attemptRequirements>;

export function snapshotStore(root: string) {
  const records = attemptRecords<RepositorySnapshot>(root, ".json", repositorySnapshot);
  return {
    save: (snapshot: RepositorySnapshot) => records.save(snapshot.attemptId, snapshot),
    load: (attemptId: string | null | undefined) => records.load(attemptId),
  };
}

export function requirementStore(root: string) {
  return attemptRecords<AttemptRequirements>(root, ".requirements.json", attemptRequirements);
}

export function attemptWorkspace(root: string): RepositoryWorkspace {
  return repositoryWorkspace(root, snapshotStore(root));
}
