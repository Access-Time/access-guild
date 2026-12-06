import { REVIEW_REQUEST_SCHEMA, type ReviewRequest } from "@access-guild/contracts";
import type { Id } from "../../convex/_generated/dataModel.js";
import type { TaskKind } from "../../convex/schema.ts";
import {
  GitHubAccessDenied,
  type GitHubApp,
  GitHubAppRejected,
  GitHubUnavailable,
  type PullRequestState,
} from "./github-app.ts";
import type { GitHubConfig } from "./github-config.ts";
import type { ApprovalScope } from "./obsolete-approvals.ts";
import { isRepositoryEnabled } from "./repository-policy.ts";
import { requirementReferences } from "./requirements.ts";
import {
  type AdmittedTask,
  type PullRequestHead,
  type PullRequestTaskRequest,
  pullRequestTaskKey,
} from "./task-admission.ts";

export type Outcome = "admitted" | "superseded" | "ignored" | "rejected" | "failed";

export interface Admission {
  status: number;
  outcome: Outcome;
  details: Record<string, unknown>;
}

export interface AdmissionIntake {
  number: number;
  repository: { id: number; fullName: string; url: string };
  installationId: number;
  source: ReviewRequest["source"];
}

export interface AdmissionBoard {
  admit(kind: TaskKind, request: PullRequestTaskRequest): Promise<AdmittedTask>;
  otherHeads(kind: TaskKind, of: PullRequestHead): Promise<Id<"tasks">[]>;
  supersede(
    kind: TaskKind,
    tasks: Id<"tasks">[],
    head: string,
    scope: ApprovalScope,
  ): Promise<Id<"tasks">[]>;
}

export interface AdmissionContext {
  config: GitHubConfig;
  github: GitHubApp;
  board: AdmissionBoard;
  deadline: AbortSignal;
}

const KINDS: readonly TaskKind[] = ["review", "explain"];
const RETRY = "retry the delivery";

export class DeadlineExceeded extends Error {}

export function withinDeadline<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const expire = () => reject(new DeadlineExceeded("admission deadline exceeded"));
    if (signal.aborted) return expire();
    signal.addEventListener("abort", expire, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", expire));
  });
}

function result(status: number, outcome: Outcome, details: Record<string, unknown>): Admission {
  return { status, outcome, details };
}

function githubFailure(
  error: unknown,
  deadline: AbortSignal,
  details: Record<string, unknown> = {},
): Admission {
  if (error instanceof GitHubAccessDenied) {
    return result(403, "rejected", {
      reason: "installation lacks access to the pull request",
      ...details,
    });
  }
  if (error instanceof GitHubAppRejected) {
    return result(500, "failed", { reason: `hub misconfigured: ${error.message}`, ...details });
  }
  if (error instanceof GitHubUnavailable || error instanceof DeadlineExceeded || deadline.aborted) {
    const cause = error instanceof GitHubUnavailable ? error.message : "deadline";
    return result(503, "failed", { reason: `GitHub unavailable (${cause}); ${RETRY}`, ...details });
  }
  throw error;
}

function boardFailure(error: unknown, what: string, details: Record<string, unknown> = {}) {
  const reason = error instanceof DeadlineExceeded ? `${what} in time` : what;
  return result(503, "failed", { reason: `${reason}; ${RETRY}`, ...details });
}

function taskRequest(intake: AdmissionIntake, pr: PullRequestState): PullRequestTaskRequest {
  const { repository } = intake;
  return {
    schema: REVIEW_REQUEST_SCHEMA,
    trigger: { kind: "automatic" },
    source: intake.source,
    repository,
    pullRequest: {
      number: pr.number,
      url: pr.url,
      head: { sha: pr.head.sha, ref: pr.head.ref, repositoryFullName: pr.head.repositoryFullName },
      base: { sha: pr.base.sha, ref: pr.base.ref },
      fromFork: pr.head.repositoryId !== repository.id,
      checkoutRef: `refs/pull/${pr.number}/head`,
    },
    requirements: requirementReferences(pr.body, repository.fullName),
  };
}

type KindAdmission = { kind: TaskKind; key: string } & (
  | { admitted: AdmittedTask }
  | { failure: unknown }
);

async function admitKinds(
  request: PullRequestTaskRequest,
  board: AdmissionBoard,
  deadline: AbortSignal,
): Promise<KindAdmission[]> {
  return Promise.all(
    KINDS.map(async (kind): Promise<KindAdmission> => {
      const key = pullRequestTaskKey(request, kind, 0);
      try {
        return { kind, key, admitted: await withinDeadline(board.admit(kind, request), deadline) };
      } catch (failure) {
        return { kind, key, failure };
      }
    }),
  );
}

async function supersessionCandidates(
  board: AdmissionBoard,
  of: PullRequestHead,
  admissions: KindAdmission[] | null,
  deadline: AbortSignal,
): Promise<Map<TaskKind, Id<"tasks">[]>> {
  const candidates = new Map<TaskKind, Id<"tasks">[]>();
  for (const kind of KINDS) {
    const admission = admissions?.find((entry) => entry.kind === kind);
    if (admission !== undefined && "admitted" in admission) {
      candidates.set(kind, [...admission.admitted.otherHeads, admission.admitted.task]);
      continue;
    }
    try {
      candidates.set(kind, await withinDeadline(board.otherHeads(kind, of), deadline));
    } catch (error) {
      if (admission === undefined) throw error;
    }
  }
  return candidates;
}

export async function admitPullRequest(
  intake: AdmissionIntake,
  context: AdmissionContext,
): Promise<Admission> {
  const { config, github, board, deadline } = context;
  const { repository } = intake;
  if (!isRepositoryEnabled(config.allowedRepositories, repository.fullName)) {
    return result(403, "rejected", { reason: "repository not enabled" });
  }

  let token: string;
  let pr: PullRequestState;
  try {
    token = await github.installationToken(intake.installationId, repository.id);
    pr = await github.pullRequest(token, repository.fullName, intake.number);
  } catch (error) {
    return githubFailure(error, deadline);
  }
  if (pr.base.repositoryId !== repository.id) {
    return result(403, "rejected", { reason: "pull request does not target this repository" });
  }
  if (pr.state !== "open") return result(200, "ignored", { reason: "pull request not open" });

  const of = { repository: repository.fullName, pr: pr.number, head: pr.head.sha };
  const admissions = pr.draft ? null : await admitKinds(taskRequest(intake, pr), board, deadline);
  const ids = idsOf(admissions);
  if (deadline.aborted && admissions?.some((entry) => "failure" in entry)) {
    return answer(admissions, [], null);
  }

  let candidates: Map<TaskKind, Id<"tasks">[]>;
  try {
    candidates = await supersessionCandidates(board, of, admissions, deadline);
  } catch (error) {
    return boardFailure(error, "Board did not list the PR's earlier tasks");
  }

  let head: string | null;
  try {
    const now = await withinDeadline(
      github.pullRequest(token, repository.fullName, pr.number),
      deadline,
    );
    head = now.state === "open" ? now.head.sha : null;
  } catch (error) {
    return githubFailure(error, deadline, ids);
  }

  const superseded: Id<"tasks">[] = [];
  if (head !== null) {
    const scope = {
      installationId: intake.installationId,
      repositoryId: repository.id,
      repository: repository.fullName,
      pr: pr.number,
    };
    try {
      for (const [kind, tasks] of candidates) {
        if (tasks.length === 0) continue;
        superseded.push(
          ...(await withinDeadline(board.supersede(kind, tasks, head, scope), deadline)),
        );
      }
    } catch (error) {
      return boardFailure(error, "Board did not record superseded work", ids);
    }
  }

  if (admissions === null) {
    return result(200, "ignored", { reason: "draft deferred until ready", superseded });
  }
  return answer(admissions, superseded, head);
}

function idsOf(admissions: KindAdmission[] | null): Record<string, unknown> {
  const review = admissions?.find((entry) => entry.kind === "review");
  const explain = admissions?.find((entry) => entry.kind === "explain");
  return {
    ...(review === undefined
      ? {}
      : "admitted" in review
        ? { taskId: review.admitted.task, requestId: review.admitted.key }
        : { requestId: review.key }),
    ...(explain === undefined
      ? {}
      : "admitted" in explain
        ? { explainTaskId: explain.admitted.task, explainRequestId: explain.admitted.key }
        : { explainRequestId: explain.key }),
  };
}

function answer(
  admissions: KindAdmission[],
  superseded: Id<"tasks">[],
  head: string | null,
): Admission {
  const ids = idsOf(admissions);
  const failed = admissions.filter((entry) => "failure" in entry);
  if (failed.length > 0) {
    const kinds = failed.map((entry) => `the ${entry.kind} task`).join(" and ");
    const late = failed.some(
      (entry) => "failure" in entry && entry.failure instanceof DeadlineExceeded,
    );
    return result(503, "failed", {
      reason: `Board did not confirm ${kinds}${late ? " in time" : ""}; ${RETRY}`,
      ...ids,
      superseded,
    });
  }
  const review = admissions.find((entry) => entry.kind === "review");
  if (review === undefined || !("admitted" in review)) throw new Error("review admission missing");
  const { task, state } = review.admitted;
  if (superseded.includes(task)) {
    return result(200, "superseded", { ...ids, supersededBy: head });
  }
  if (state === "canceled") {
    return result(200, "ignored", {
      reason: "automatic review of this head was canceled earlier; a new push requests another",
      ...ids,
    });
  }
  if (state === "failed") {
    return result(200, "ignored", {
      reason: "automatic review of this head failed; close and reopen the pull request to retry",
      ...ids,
    });
  }
  return result(202, "admitted", { ...ids, superseded });
}
