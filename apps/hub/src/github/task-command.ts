import type { TaskKind } from "@access-guild/contracts/agent-roles";
import { TASK_REQUEST_SCHEMA } from "@access-guild/contracts/task-request";
import type { ManualTaskAdmission, OpenTask } from "../board/task-admission.ts";
import {
  type Admission,
  type AdmissionContext,
  type AdmissionIntake,
  admissibleSubject,
  boardFailure,
  githubFailure,
  isAdmission,
  result,
  supersedeBehindCurrentHead,
  withinDeadline,
} from "./admission.ts";
import type { PullRequestState } from "./github-app.ts";
import { isRepositoryEnabled } from "./repository-policy.ts";
import { hasWriteAccess, WRITE_ACCESS_TOKEN_PERMISSIONS } from "./write-access.ts";

export interface TaskCommand {
  commentId: number;
  sender: string;
}

export interface TaskCommandIntake extends AdmissionIntake {
  kind: TaskKind;
  command: TaskCommand;
}

const ACKNOWLEDGEMENT_PERMISSIONS = { pull_requests: "write" } as const;
export const TASK_COMMANDS: Record<TaskKind, string> = { review: "/review", explain: "/explain" };
const WORK_NAMES: Record<TaskKind, string> = { review: "review", explain: "walkthrough" };
const TASK_NAMES: Record<TaskKind, string> = {
  review: "a review task",
  explain: "an explain task",
};

export async function admitTaskCommand(
  intake: TaskCommandIntake,
  context: AdmissionContext,
): Promise<Admission> {
  const { config, github, board, deadline } = context;
  const { repository, kind, command } = intake;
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
    const permission = await github.repositoryPermission(
      token,
      repository.fullName,
      command.sender,
    );
    if (!hasWriteAccess(permission)) {
      return result(200, "ignored", { reason: "sender lacks write access", permission });
    }
    pr = await github.pullRequest(token, repository.fullName, intake.number);
  } catch (error) {
    return githubFailure(error, deadline);
  }
  const subject = admissibleSubject(intake, pr);
  if (isAdmission(subject)) {
    if (subject.outcome !== "ignored") return subject;
    const reply = await replyTo(
      intake,
      context,
      `This pull request is ${pr.state}, so the hub starts no ${WORK_NAMES[kind]}. Reopen it to ask again.`,
    );
    return { ...subject, details: { ...subject.details, reply } };
  }

  let admission: ManualTaskAdmission;
  try {
    admission = await withinDeadline(
      board.admitManualTask(kind, {
        schema: TASK_REQUEST_SCHEMA,
        trigger: { kind: "manual", ...command },
        subject,
      }),
      deadline,
    );
  } catch (error) {
    return boardFailure(error, "Board did not confirm the manual task");
  }
  if ("open" in admission) return refuseOpenTask(intake, context, pr.head.sha, admission.open);
  const { admitted } = admission;
  const ids = { taskId: admitted.task, requestId: admitted.key };

  const supersession = await supersedeBehindCurrentHead(
    intake,
    token,
    new Map([[kind, [...admitted.otherVersions, admitted.task]]]),
    context,
    ids,
  );
  if (isAdmission(supersession)) return supersession;
  if (supersession.superseded.includes(admitted.task)) {
    return result(200, "superseded", { ...ids, supersededBy: supersession.head });
  }
  const reaction = await acknowledge(intake, context);
  return result(202, "admitted", { ...ids, superseded: supersession.superseded, reaction });
}

function acknowledge(intake: TaskCommandIntake, context: AdmissionContext): Promise<string> {
  return asApp(intake, context, "eyes", (token) =>
    context.github.addIssueCommentReaction(
      token,
      intake.repository.fullName,
      intake.command.commentId,
      "eyes",
    ),
  );
}

async function refuseOpenTask(
  intake: TaskCommandIntake,
  context: AdmissionContext,
  head: string,
  open: OpenTask,
): Promise<Admission> {
  const short = head.slice(0, 7);
  const work = WORK_NAMES[intake.kind];
  const [reason, text] =
    open.state === "ready"
      ? [
          `${TASK_NAMES[intake.kind]} of this head is waiting for an agent`,
          `A ${work} of this head (\`${short}\`) is already waiting for an agent, so the hub starts no new ${work}.`,
        ]
      : [
          `${TASK_NAMES[intake.kind]} of this head is running`,
          `A ${work} of this head (\`${short}\`) is already running. ${runningTimes(open)}, so the hub starts no new ${work}.`,
        ];
  const reply = await replyTo(intake, context, text);
  return result(200, "ignored", { reason, taskId: open.task, reply });
}

function runningTimes(open: OpenTask & { state: "claimed" }): string {
  const at = (time: number) => `${new Date(time).toISOString().slice(0, 16).replace("T", " ")} UTC`;
  const started =
    open.startedAt === undefined ? "It started" : `It started at ${at(open.startedAt)}`;
  return open.deadline === undefined
    ? started
    : `${started} and ends by ${at(open.deadline)} at the latest`;
}

function replyTo(
  intake: TaskCommandIntake,
  context: AdmissionContext,
  text: string,
): Promise<string> {
  return asApp(intake, context, "posted", (token) =>
    context.github.createIssueComment(
      token,
      intake.repository.fullName,
      intake.number,
      `> ${TASK_COMMANDS[intake.kind]}\n\n${text}`,
    ),
  );
}

async function asApp(
  { installationId, repository }: TaskCommandIntake,
  { github, deadline }: AdmissionContext,
  done: string,
  act: (token: string) => Promise<unknown>,
): Promise<string> {
  try {
    await withinDeadline(
      (async () =>
        act(
          await github.installationToken(
            installationId,
            repository.id,
            ACKNOWLEDGEMENT_PERMISSIONS,
          ),
        ))(),
      deadline,
    );
    return done;
  } catch (error) {
    return `failed: ${error instanceof Error ? error.message : "unknown error"}`;
  }
}
