import { readLog } from "@access-guild/agent-runtime/read-log";
import {
  type AgentWorkspace,
  type OpenWorkspace,
  WorkspaceUnavailable,
} from "@access-guild/agent-worker";
import type { AttemptInput } from "@access-guild/agent-worker/attempt";
import type { BoardClient } from "@access-guild/agent-worker/board-client";
import type { AgentAccess } from "@access-guild/agent-worker/board-runtime";
import { AnalysisError } from "@access-guild/agent-worker/checked-session";
import { type ChangedFile, changedFiles, type RepositorySnapshot } from "../repository-snapshot.ts";
import { type PublicPageFetch, publicPageFetcher } from "../requirements/public-page.ts";
import {
  type RetrievedRequirements,
  retrieveRequirements,
} from "../requirements/requirement-sources.ts";
import { attemptWorkspace, requirementStore } from "../snapshot/attempt-workspace.ts";
import { hubRepositorySource } from "../snapshot/repository-access.ts";
import {
  RepositoryAccessRefused,
  type RepositorySource,
  type RepositoryWorkspace,
  SnapshotUnavailable,
  type SweepResult,
} from "../snapshot/repository-workspace.ts";
import type { PullRequestTaskRequest } from "./pull-request-task.ts";

export interface PullRequestFacts {
  snapshot: RepositorySnapshot;
  changed: ChangedFile[];
  requirements: RetrievedRequirements;
}

export type RepositorySourceFor = (input: AttemptInput<PullRequestTaskRequest>) => RepositorySource;

export interface WorkspaceDir {
  setting: string;
  dir: string;
}

export interface PullRequestWorkspaceAt {
  root: string;
  sourceFor: RepositorySourceFor;
  board?: BoardClient;
  fetchPage?: PublicPageFetch;
}

export interface FactsContext {
  input: AttemptInput<PullRequestTaskRequest>;
  board?: BoardClient;
}

type FactsOf<Facts> = (pullRequest: PullRequestFacts, context: FactsContext) => Promise<Facts>;

export interface PullRequestWorkspace<Facts> extends AgentWorkspace<PullRequestTaskRequest, Facts> {
  dir(env?: NodeJS.ProcessEnv): string;
  at(options: PullRequestWorkspaceAt): OpenWorkspace<PullRequestTaskRequest, Facts>;
  sweep(env: NodeJS.ProcessEnv, signal: AbortSignal): Promise<string>;
}

export function pullRequestWorkspace<Facts>(
  options: WorkspaceDir & { facts: FactsOf<Facts> },
): PullRequestWorkspace<Facts>;
export function pullRequestWorkspace(options: WorkspaceDir): PullRequestWorkspace<PullRequestFacts>;
export function pullRequestWorkspace<Facts>(
  options: WorkspaceDir & { facts?: FactsOf<Facts> },
): PullRequestWorkspace<Facts | PullRequestFacts> {
  const facts = options.facts ?? (async (pullRequest: PullRequestFacts) => pullRequest);
  const dir = (env: NodeJS.ProcessEnv = process.env) => env[options.setting] ?? options.dir;
  const at = ({
    root,
    sourceFor,
    board,
    fetchPage = publicPageFetcher(),
  }: PullRequestWorkspaceAt) => {
    const workspace = attemptWorkspace(root);
    const reads = readLog(root);
    return {
      async prepare(input: AttemptInput<PullRequestTaskRequest>) {
        const source = sourceFor(input);
        const snapshot = await prepareSnapshot(workspace, input, source);
        const changed = await changedFiles(snapshot);
        const requirements = await retrieveAttemptRequirements(workspace, input, source, fetchPage);
        return facts({ snapshot, changed, requirements }, { input, ...(board ? { board } : {}) });
      },
      reads: (attemptId: string) => reads.load(attemptId),
    };
  };
  return {
    dir,
    at,
    open: (env: NodeJS.ProcessEnv, { board }: AgentAccess) =>
      at({ root: dir(env), sourceFor: hubSourceFor(board), board }),
    sweep: async (env, signal) => sweepSummary(await attemptWorkspace(dir(env)).sweep({ signal })),
  };
}

function sweepSummary({ attemptFiles, pins, caches, failures }: SweepResult): string {
  const done = `removed ${attemptFiles} attempt files and ${pins} snapshot pins, collected ${caches} repository caches`;
  return failures.length === 0 ? done : `${done}; could not sweep ${failures.join("; ")}`;
}

export function hubSourceFor(board: Pick<BoardClient, "repositoryAccess">): RepositorySourceFor {
  return ({ request, taskId, epoch, signal }) =>
    hubRepositorySource({
      board,
      task: { taskId, epoch },
      repository: {
        id: request.subject.repository.id,
        fullName: request.subject.repository.fullName,
      },
      headSha: request.subject.pullRequest.head.sha,
      signal,
    });
}

async function prepareSnapshot(
  workspace: RepositoryWorkspace,
  input: AttemptInput<PullRequestTaskRequest>,
  source: RepositorySource,
): Promise<RepositorySnapshot> {
  const { attemptId, request, signal } = input;
  try {
    return await workspace.prepare({ attemptId, subject: request.subject, source, signal });
  } catch (error) {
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
  input: AttemptInput<PullRequestTaskRequest>,
  source: RepositorySource,
  fetchPage: PublicPageFetch,
): Promise<RetrievedRequirements> {
  const requirements = await retrieveRequirements({
    subject: input.request.subject,
    ...(source.github ? { github: source.github } : {}),
    fetchPage,
    signal: input.signal,
  });
  await requirementStore(workspace.root).save(input.attemptId, requirements);
  return requirements;
}
