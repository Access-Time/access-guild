import { TASK_KINDS, type TaskKind } from "@access-guild/contracts/agent-roles";
import {
  GITHUB_PULL_REQUEST,
  type GitHubPullRequest,
  gitHubPullRequest,
} from "@access-guild/contracts/subjects/github-pull-request";
import { TASK_REQUEST_SCHEMA } from "@access-guild/contracts/task-request";
import type { Id } from "../../convex/_generated/dataModel.js";
import type { SubjectVersion } from "../board/subject-identity.ts";
import {
  type AdmittedTask,
  type ManualTaskAdmission,
  type TaskRequestDraft,
  taskKey,
} from "../board/task-admission.ts";
import { gateAuthor } from "./author-gate.ts";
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
import { requirementReferences, specSection } from "./requirements.ts";
import { gateSpec } from "./spec-gate.ts";
import { gitHubPullRequestIdentity } from "./subject.ts";
import { hasWriteAccess, WRITE_ACCESS_TOKEN_PERMISSIONS } from "./write-access.ts";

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
  webhook: GitHubPullRequest["webhook"];
}

export interface AdmissionBoard {
  admit(kind: TaskKind, request: TaskRequestDraft): Promise<AdmittedTask>;
  admitManualTask(kind: TaskKind, request: TaskRequestDraft): Promise<ManualTaskAdmission>;
  otherVersions(kind: TaskKind, of: SubjectVersion): Promise<Id<"tasks">[]>;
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

const RETRY = "retry the delivery";
const AUTOMATIC_KINDS_WITHOUT_SPEC: readonly TaskKind[] = ["explain"];

export class DeadlineExceeded extends Error {}

export function withinDeadline<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const expire = () => reject(new DeadlineExceeded("admission deadline exceeded"));
    if (signal.aborted) return expire();
    signal.addEventListener("abort", expire, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", expire));
  });
}

export function result(
  status: number,
  outcome: Outcome,
  details: Record<string, unknown>,
): Admission {
  return { status, outcome, details };
}

export function githubFailure(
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

export function boardFailure(error: unknown, what: string, details: Record<string, unknown> = {}) {
  const reason = error instanceof DeadlineExceeded ? `${what} in time` : what;
  return result(503, "failed", { reason: `${reason}; ${RETRY}`, ...details });
}

export function isAdmission<T extends object>(value: T | Admission): value is Admission {
  return "outcome" in value && "status" in value;
}

const withSpec = (spec: string | undefined) => (spec === undefined ? {} : { spec });

function pullRequestSubject(intake: AdmissionIntake, pr: PullRequestState): GitHubPullRequest {
  const { repository } = intake;
  return {
    source: GITHUB_PULL_REQUEST,
    webhook: intake.webhook,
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
    description: { title: pr.title, body: pr.body ?? "" },
    ...withSpec(specSection(pr.body)),
  };
}

type KindAdmission = { kind: TaskKind; key: string } & (
  | { admitted: AdmittedTask }
  | { failure: unknown }
);

async function admitKinds(
  request: TaskRequestDraft,
  kinds: readonly TaskKind[],
  board: AdmissionBoard,
  deadline: AbortSignal,
): Promise<KindAdmission[]> {
  return Promise.all(
    kinds.map(async (kind): Promise<KindAdmission> => {
      const key = taskKey(request, kind, 0);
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
  of: SubjectVersion,
  admissions: KindAdmission[] | null,
  deadline: AbortSignal,
): Promise<Map<TaskKind, Id<"tasks">[]>> {
  const candidates = new Map<TaskKind, Id<"tasks">[]>();
  for (const kind of TASK_KINDS) {
    const admission = admissions?.find((entry) => entry.kind === kind);
    if (admission !== undefined && "admitted" in admission) {
      candidates.set(kind, [...admission.admitted.otherVersions, admission.admitted.task]);
      continue;
    }
    try {
      candidates.set(kind, await withinDeadline(board.otherVersions(kind, of), deadline));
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
    token = await github.installationToken(
      intake.installationId,
      repository.id,
      WRITE_ACCESS_TOKEN_PERMISSIONS,
    );
    pr = await github.pullRequest(token, repository.fullName, intake.number);
  } catch (error) {
    return githubFailure(error, deadline);
  }
  const subject = admissibleSubject(intake, pr);
  if (isAdmission(subject)) return subject;
  const { subjectKey, version } = gitHubPullRequestIdentity(subject);
  const of = { subjectKey, version };

  let permission: string;
  try {
    permission = await withinDeadline(
      github.repositoryPermission(token, repository.fullName, pr.author),
      deadline,
    );
  } catch (error) {
    return githubFailure(error, deadline);
  }
  if (!hasWriteAccess(permission)) {
    const author = { author: pr.author, permission };
    const followed = await supersedeEarlierHeads(intake, token, of, context, author);
    if (isAdmission(followed)) return followed;
    return gateAuthor(github, intake, pr.draft, { ...author, superseded: followed.superseded });
  }
  const request: TaskRequestDraft = {
    schema: TASK_REQUEST_SCHEMA,
    trigger: { kind: "automatic" },
    subject,
  };
  const kinds = subject.spec === undefined ? AUTOMATIC_KINDS_WITHOUT_SPEC : TASK_KINDS;
  const admissions = pr.draft ? null : await admitKinds(request, kinds, board, deadline);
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

  const followed = await supersedeBehindCurrentHead(intake, token, candidates, context, ids);
  if (isAdmission(followed)) return followed;
  const { head, superseded } = followed;

  if (admissions === null) {
    return result(200, "ignored", { reason: "draft deferred until ready", superseded });
  }
  const answered = answer(admissions, superseded, head);
  if (subject.spec !== undefined || answered.outcome === "failed") return answered;
  return { ...answered, details: { ...answered.details, ...(await gateSpec(github, intake)) } };
}

async function supersedeEarlierHeads(
  intake: AdmissionIntake,
  token: string,
  of: SubjectVersion,
  context: AdmissionContext,
  details: Record<string, unknown>,
): Promise<{ head: string | null; superseded: Id<"tasks">[] } | Admission> {
  let candidates: Map<TaskKind, Id<"tasks">[]>;
  try {
    candidates = await supersessionCandidates(context.board, of, null, context.deadline);
  } catch (error) {
    return boardFailure(error, "Board did not list the PR's earlier tasks", details);
  }
  return supersedeBehindCurrentHead(intake, token, candidates, context, details);
}

export function admissibleSubject(
  intake: AdmissionIntake,
  pr: PullRequestState,
): GitHubPullRequest | Admission {
  if (pr.base.repositoryId !== intake.repository.id) {
    return result(403, "rejected", { reason: "pull request does not target this repository" });
  }
  if (pr.state !== "open") return result(200, "ignored", { reason: "pull request not open" });
  const parsed = gitHubPullRequest.safeParse(pullRequestSubject(intake, pr));
  if (parsed.success) return parsed.data;
  const issue = parsed.error.issues[0];
  const where = issue === undefined ? "" : `${issue.path.join(".")}: ${issue.message}`;
  return result(422, "rejected", {
    reason: `pull request does not fit the task request contract (${where})`,
  });
}

export async function supersedeBehindCurrentHead(
  intake: AdmissionIntake,
  token: string,
  candidates: Map<TaskKind, Id<"tasks">[]>,
  { github, board, deadline }: AdmissionContext,
  ids: Record<string, unknown>,
): Promise<{ head: string | null; superseded: Id<"tasks">[] } | Admission> {
  const { repository } = intake;
  let head: string | null;
  try {
    const now = await withinDeadline(
      github.pullRequest(token, repository.fullName, intake.number),
      deadline,
    );
    head = now.state === "open" ? now.head.sha : null;
  } catch (error) {
    return githubFailure(error, deadline, ids);
  }

  const superseded: Id<"tasks">[] = [];
  if (head === null) return { head, superseded };
  const scope = {
    installationId: intake.installationId,
    repositoryId: repository.id,
    repository: repository.fullName,
    pr: intake.number,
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
  return { head, superseded };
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
  const admitted = admissions.flatMap((entry) => ("admitted" in entry ? [entry] : []));
  if (admitted.every(({ admitted: { task } }) => superseded.includes(task))) {
    return result(200, "superseded", { ...ids, supersededBy: head });
  }
  const notes = admitted.flatMap(({ kind, admitted: { task, state } }) => {
    const note = notAdmitted(kind, state, superseded.includes(task), head);
    return note === null ? [] : [note];
  });
  if (notes.length === admitted.length) {
    return result(200, "ignored", { reason: notes.join("; "), ...ids });
  }
  return result(202, "admitted", { ...ids, superseded, ...(notes.length > 0 ? { notes } : {}) });
}

function notAdmitted(
  kind: TaskKind,
  state: AdmittedTask["state"],
  superseded: boolean,
  head: string | null,
): string | null {
  if (superseded) return `the ${kind} task was superseded by head ${head}`;
  if (state === "canceled") {
    return `the ${kind} task of this head was canceled earlier; a new push requests another`;
  }
  if (state === "failed") {
    return `the ${kind} task of this head failed; close and reopen the pull request to retry`;
  }
  return null;
}
