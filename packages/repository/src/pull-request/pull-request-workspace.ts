import { readLog } from "@access-guild/agent-runtime/read-log";
import {
  type AgentWorkspace,
  type OpenWorkspace,
  WorkspaceUnavailable,
} from "@access-guild/agent-worker";
import type { AttemptInput } from "@access-guild/agent-worker/attempt";
import type { AgentAccess } from "@access-guild/agent-worker/board-runtime";
import { AnalysisError } from "@access-guild/agent-worker/checked-session";
import type { ReviewRequest } from "@access-guild/contracts";
import { type ChangedFile, changedFiles, type RepositorySnapshot } from "../repository-snapshot.ts";
import { type PublicPageFetch, publicPageFetcher } from "../requirements/public-page.ts";
import {
  type RetrievedRequirements,
  retrieveRequirements,
} from "../requirements/requirement-sources.ts";
import { attemptWorkspace, requirementStore } from "../snapshot/attempt-workspace.ts";
import {
  type BridgeCredential,
  bridgeCredential,
  bridgeRepositorySource,
} from "../snapshot/bridge-source.ts";
import { RepositoryAccessUnconfigured } from "../snapshot/repository-access.ts";
import {
  RepositoryAccessRefused,
  type RepositorySource,
  type RepositoryWorkspace,
  SnapshotUnavailable,
  type SweepResult,
} from "../snapshot/repository-workspace.ts";

export interface PullRequestFacts {
  snapshot: RepositorySnapshot;
  changed: ChangedFile[];
  requirements: RetrievedRequirements;
}

export type RepositorySourceFor = (input: AttemptInput<ReviewRequest>) => RepositorySource;

export interface WorkspaceDir {
  setting: string;
  dir: string;
}

export interface PullRequestWorkspaceAt {
  root: string;
  sourceFor: RepositorySourceFor;
  fetchPage?: PublicPageFetch;
}

export interface PullRequestWorkspace<Facts> extends AgentWorkspace<ReviewRequest, Facts> {
  dir(env?: NodeJS.ProcessEnv): string;
  at(options: PullRequestWorkspaceAt): OpenWorkspace<ReviewRequest, Facts>;
  sweep(env: NodeJS.ProcessEnv, signal: AbortSignal): Promise<string>;
}

export function pullRequestWorkspace<Facts>(
  options: WorkspaceDir & { facts(pullRequest: PullRequestFacts): Promise<Facts> },
): PullRequestWorkspace<Facts>;
export function pullRequestWorkspace(options: WorkspaceDir): PullRequestWorkspace<PullRequestFacts>;
export function pullRequestWorkspace<Facts>(
  options: WorkspaceDir & { facts?(pullRequest: PullRequestFacts): Promise<Facts> },
): PullRequestWorkspace<Facts | PullRequestFacts> {
  const facts = options.facts ?? (async (pullRequest: PullRequestFacts) => pullRequest);
  const dir = (env: NodeJS.ProcessEnv = process.env) => env[options.setting] ?? options.dir;
  const at = ({ root, sourceFor, fetchPage = publicPageFetcher() }: PullRequestWorkspaceAt) => {
    const workspace = attemptWorkspace(root);
    const reads = readLog(root);
    return {
      async prepare(input: AttemptInput<ReviewRequest>) {
        const source = sourceFor(input);
        const snapshot = await prepareSnapshot(workspace, input, source);
        const changed = await changedFiles(snapshot);
        const requirements = await retrieveAttemptRequirements(workspace, input, source, fetchPage);
        return facts({ snapshot, changed, requirements });
      },
      reads: (attemptId: string) => reads.load(attemptId),
    };
  };
  return {
    dir,
    at,
    open: (env: NodeJS.ProcessEnv, { role }: AgentAccess) =>
      at({ root: dir(env), sourceFor: bridgeSourceFor(env, bridgeCredential(env, role)) }),
    sweep: async (env, signal) => sweepSummary(await attemptWorkspace(dir(env)).sweep({ signal })),
  };
}

function sweepSummary({ attemptFiles, pins, caches, failures }: SweepResult): string {
  const done = `removed ${attemptFiles} attempt files and ${pins} snapshot pins, collected ${caches} repository caches`;
  return failures.length === 0 ? done : `${done}; could not sweep ${failures.join("; ")}`;
}

export function bridgeSourceFor(
  env: NodeJS.ProcessEnv,
  credential: BridgeCredential,
): RepositorySourceFor {
  return ({ request, taskId, signal }) =>
    bridgeRepositorySource({
      bridgeUrl: env.BRIDGE_URL?.trim() ?? "",
      credential,
      taskId,
      repository: { id: request.repository.id, fullName: request.repository.fullName },
      headSha: request.pullRequest.head.sha,
      signal,
    });
}

async function prepareSnapshot(
  workspace: RepositoryWorkspace,
  input: AttemptInput<ReviewRequest>,
  source: RepositorySource,
): Promise<RepositorySnapshot> {
  const { attemptId, request, signal } = input;
  try {
    return await workspace.prepare({ attemptId, request, source, signal });
  } catch (error) {
    if (error instanceof RepositoryAccessUnconfigured) {
      throw new AnalysisError(
        "config",
        `Repository access is not set up: ${error.message}`,
        "`pnpm factory setup`",
      );
    }
    if (error instanceof RepositoryAccessRefused) {
      throw new AnalysisError("access-refused", `Repository access refused: ${error.message}`);
    }
    if (error instanceof SnapshotUnavailable) {
      throw new WorkspaceUnavailable(
        `The pinned PR snapshot could not be obtained: ${error.message}`,
        error.message,
      );
    }
    throw error;
  }
}

async function retrieveAttemptRequirements(
  workspace: RepositoryWorkspace,
  input: AttemptInput<ReviewRequest>,
  source: RepositorySource,
  fetchPage: PublicPageFetch,
): Promise<RetrievedRequirements> {
  const requirements = await retrieveRequirements({
    request: input.request,
    ...(source.github ? { github: source.github } : {}),
    fetchPage,
    signal: input.signal,
  });
  await requirementStore(workspace.root).save(input.attemptId, requirements);
  return requirements;
}
