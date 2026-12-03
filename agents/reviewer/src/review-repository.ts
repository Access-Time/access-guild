import { AgentSessionUnavailable } from "@access-guild/agent-runtime/agent-session";
import { readCredential } from "@access-guild/agent-runtime/credentials";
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
import { attemptRecords } from "./attempt-records.ts";
import type { ReviewerCredential } from "./board-access.ts";

/**
 * The reviewer's wiring of the repository snapshot library: snapshot bindings and retrieved
 * requirements as attempt records in the workspace volume, and repository access with the
 * reviewer's credential (its paired session, or the mounted legacy reviewer access key).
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

/** Repository caches and attempt snapshots under the reviewer's workspace volume. */
export function repositoryWorkspace(root: string): RepositoryWorkspace {
  return workspaceAt(root, snapshotStore(root));
}

/**
 * Repository access through the GitHub bridge, with the reviewer's credential at each request: a
 * paired machine's session token, or the legacy reviewer access key read from `keyFile`.
 */
export function bridgeRepositorySource(
  options: Omit<BridgeSourceOptions, "accessKey" | "refusedFix"> &
    ({ keyFile: string } | { credential: ReviewerCredential }),
): RepositorySource {
  if ("keyFile" in options) {
    const { keyFile, ...rest } = options;
    return bridgeSource({
      ...rest,
      accessKey: () => readCredential(keyFile, "Reviewer access key"),
    });
  }
  const { credential, ...rest } = options;
  if (credential.mode === "legacy") return bridgeSource({ ...rest, accessKey: credential.bearer });
  return bridgeSource({
    ...rest,
    accessKey: async () => {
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
    refusedFix:
      "the bridge refused this machine's session: pair it again (`pnpm factory setup` with a new pairing code), then `pnpm factory up`",
  });
}
