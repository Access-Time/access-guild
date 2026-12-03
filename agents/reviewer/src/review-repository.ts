import { readCredential } from "@access-guild/agent-runtime/credentials";
import type { RepositorySnapshot } from "@access-guild/repository-snapshot";
import {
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

/**
 * The reviewer's wiring of the repository snapshot library: snapshot bindings and retrieved
 * requirements as attempt records in the workspace volume, and repository access with the mounted
 * reviewer access key.
 */

/** Snapshot bindings by attempt, written by trusted code before the attempt's session starts. */
export function snapshotStore(root: string) {
  const records = attemptRecords<RepositorySnapshot>(root, ".json");
  return {
    save: (snapshot: RepositorySnapshot) => records.save(snapshot.attemptId, snapshot),
    load: (attemptId: string | null | undefined) => records.load(attemptId),
  };
}

/** An attempt's retrieved requirements, kept beside its snapshot so a resumed attempt reads the same versions. */
export function requirementStore(root: string) {
  return attemptRecords<RetrievedRequirements>(root, ".requirements.json");
}

/** Repository caches and attempt snapshots under the reviewer's workspace volume. */
export function repositoryWorkspace(root: string): RepositoryWorkspace {
  return workspaceAt(root, snapshotStore(root));
}

/** Repository access through the GitHub bridge, with the reviewer access key read from `keyFile` at each request. */
export function bridgeRepositorySource(
  options: Omit<BridgeSourceOptions, "accessKey"> & { keyFile: string },
): RepositorySource {
  const { keyFile, ...rest } = options;
  return bridgeSource({ ...rest, accessKey: () => readCredential(keyFile, "Reviewer access key") });
}
