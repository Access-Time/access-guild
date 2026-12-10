import { TASK_REQUEST_SCHEMA } from "@access-guild/contracts/task-request";
import type { AdmittedTask } from "../board/task-admission.ts";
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

export interface ReviewCommand {
  commentId: number;
  sender: string;
}

export interface ReReviewIntake extends AdmissionIntake {
  command: ReviewCommand;
}

const WRITE_PERMISSIONS = new Set(["admin", "write"]);
const READ_PERMISSIONS = { pull_requests: "read", metadata: "read" } as const;
const REACTION_PERMISSIONS = { pull_requests: "write" } as const;

export async function admitReReview(
  intake: ReReviewIntake,
  context: AdmissionContext,
): Promise<Admission> {
  const { config, github, board, deadline } = context;
  const { repository, command } = intake;
  if (!isRepositoryEnabled(config.allowedRepositories, repository.fullName)) {
    return result(403, "rejected", { reason: "repository not enabled" });
  }

  let token: string;
  let pr: PullRequestState;
  try {
    token = await github.installationToken(intake.installationId, repository.id, READ_PERMISSIONS);
    const permission = await github.repositoryPermission(
      token,
      repository.fullName,
      command.sender,
    );
    if (!WRITE_PERMISSIONS.has(permission)) {
      return result(200, "ignored", { reason: "sender lacks write access", permission });
    }
    pr = await github.pullRequest(token, repository.fullName, intake.number);
  } catch (error) {
    return githubFailure(error, deadline);
  }
  const subject = admissibleSubject(intake, pr);
  if (isAdmission(subject)) return subject;

  let admitted: AdmittedTask;
  try {
    admitted = await withinDeadline(
      board.admitReReview({
        schema: TASK_REQUEST_SCHEMA,
        trigger: { kind: "manual", ...command },
        subject,
      }),
      deadline,
    );
  } catch (error) {
    return boardFailure(error, "Board did not confirm the re-review");
  }
  const ids = { taskId: admitted.task, requestId: admitted.key };

  const followed = await supersedeBehindCurrentHead(
    intake,
    token,
    new Map([["review", [...admitted.otherVersions, admitted.task]]]),
    context,
    ids,
  );
  if (isAdmission(followed)) return followed;
  if (followed.superseded.includes(admitted.task)) {
    return result(200, "superseded", { ...ids, supersededBy: followed.head });
  }
  const reaction = await acknowledge(intake, context);
  return result(202, "admitted", { ...ids, superseded: followed.superseded, reaction });
}

async function acknowledge(
  { installationId, repository, command }: ReReviewIntake,
  { github, deadline }: AdmissionContext,
): Promise<string> {
  try {
    await withinDeadline(
      (async () => {
        const token = await github.installationToken(
          installationId,
          repository.id,
          REACTION_PERMISSIONS,
        );
        await github.addIssueCommentReaction(token, repository.fullName, command.commentId, "eyes");
      })(),
      deadline,
    );
    return "eyes";
  } catch (error) {
    return `failed: ${error instanceof Error ? error.message : "unknown error"}`;
  }
}
