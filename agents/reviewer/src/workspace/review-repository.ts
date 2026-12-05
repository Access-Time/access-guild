import { appendFile, mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { AgentSessionUnavailable } from "@access-guild/agent-runtime/agent-session";
import type { RepositorySnapshot } from "@access-guild/repository-snapshot";
import {
  BridgeCredentialUnavailable,
  type BridgeSourceOptions,
  bridgeRepositorySource as bridgeSource,
} from "@access-guild/repository-snapshot/repository-access";
import type { RetrievedRequirements } from "@access-guild/repository-snapshot/requirement-sources";
import {
  type RepositorySource,
  type RepositoryWorkspace,
  repositoryWorkspace as workspaceAt,
} from "@access-guild/repository-snapshot/workspace";
import { z } from "zod";
import type { ReviewerCredential } from "../board/board-access.ts";
import type { InspectionRecord } from "../tools/review-tools.ts";
import { attemptRecords, isAttemptId } from "./attempt-records.ts";

/**
 * The reviewer's wiring of the repository snapshot library: snapshot bindings and retrieved
 * requirements as attempt records in the workspace volume, and repository access with the
 * reviewer's paired session.
 */

/** Snapshot bindings by attempt, written by trusted code before the attempt's session starts. */
export function snapshotStore(root: string) {
  const records = attemptRecords<RepositorySnapshot>(root, ".json");
  return {
    save: (snapshot: RepositorySnapshot) => records.save(snapshot.attemptId, snapshot),
    load: (attemptId: string | null | undefined) => records.load(attemptId),
  };
}

/** An attempt's retrieved requirements, kept beside its snapshot for the requirement tool to read. */
export function requirementStore(root: string) {
  return attemptRecords<RetrievedRequirements>(root, ".requirements.json");
}

export interface ReadEntry extends InspectionRecord {
  agent: string;
  sessionId: string | null;
}

export function readLog(root: string) {
  const file = (attemptId: string) => join(root, "attempts", `${attemptId}.reads.jsonl`);
  return {
    async append(attemptId: string, entry: ReadEntry): Promise<void> {
      if (!isAttemptId(attemptId)) return;
      await mkdir(join(root, "attempts"), { recursive: true });
      await appendFile(file(attemptId), `${JSON.stringify(entry)}\n`, { mode: 0o600 });
    },
    async load(attemptId: string): Promise<ReadEntry[]> {
      if (!isAttemptId(attemptId)) return [];
      try {
        const text = await readFile(file(attemptId), "utf8");
        return text
          .split("\n")
          .filter((line) => line.trim())
          .map((line) => readEntry.parse(JSON.parse(line)));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
        throw error;
      }
    },
  };
}

const readEntry = z.object({
  agent: z.string(),
  sessionId: z.string().nullable(),
  path: z.string(),
  scope: z.enum(["diff", "head", "base", "requirement"]),
  from: z.number(),
  to: z.number(),
  total: z.number(),
});

/** Repository caches and attempt snapshots under the reviewer's workspace volume. */
export function repositoryWorkspace(root: string): RepositoryWorkspace {
  return workspaceAt(root, snapshotStore(root));
}

/**
 * Repository access through the bridge, with the paired machine's session token at each request.
 */
export function bridgeRepositorySource(
  options: Omit<BridgeSourceOptions, "sessionToken"> & { credential: ReviewerCredential },
): RepositorySource {
  const { credential, ...rest } = options;
  return bridgeSource({
    ...rest,
    sessionToken: async () => {
      try {
        return await credential.bearer();
      } catch (error) {
        // The session route could not answer now: the task is retried, nothing is misconfigured.
        if (error instanceof AgentSessionUnavailable) {
          throw new BridgeCredentialUnavailable(error.message);
        }
        throw error;
      }
    },
  });
}
