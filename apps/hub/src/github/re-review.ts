import { TASK_REQUEST_SCHEMA } from "@access-guild/contracts/task-request";
import type { OpenReview, ReReviewAdmission } from "../board/task-admission.ts";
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
const ACKNOWLEDGEMENT_PERMISSIONS = { pull_requests: "write" } as const;
const COMMAND_QUOTE = "> /review";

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
  if (isAdmission(subject)) {
    if (subject.outcome !== "ignored") return subject;
    const reply = await replyTo(
      intake,
      context,
      `This pull request is ${pr.state}, so the hub starts no review. Reopen it to ask again.`,
    );
    return { ...subject, details: { ...subject.details, reply } };
  }

  let admission: ReReviewAdmission;
  try {
    admission = await withinDeadline(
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
  if ("open" in admission) return refuseOpenReview(intake, context, pr.head.sha, admission.open);
  const { admitted } = admission;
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
          ACKNOWLEDGEMENT_PERMISSIONS,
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

async function refuseOpenReview(
  intake: ReReviewIntake,
  context: AdmissionContext,
  head: string,
  open: OpenReview,
): Promise<Admission> {
  const short = head.slice(0, 7);
  const [reason, text] =
    open.state === "ready"
      ? [
          "a review task of this head is waiting for an agent",
          `A review of this head (\`${short}\`) is already waiting for an agent, so the hub starts no new review.`,
        ]
      : [
          "a review task of this head is running",
          `A review of this head (\`${short}\`) is already running. ${runningTimes(open)}, so the hub starts no new review.`,
        ];
  const reply = await replyTo(intake, context, text);
  return result(200, "ignored", { reason, taskId: open.task, reply });
}

function runningTimes(open: OpenReview & { state: "claimed" }): string {
  const at = (time: number) => `${new Date(time).toISOString().slice(0, 16).replace("T", " ")} UTC`;
  const started =
    open.startedAt === undefined ? "It started" : `It started at ${at(open.startedAt)}`;
  return open.deadline === undefined
    ? started
    : `${started} and ends by ${at(open.deadline)} at the latest`;
}

async function replyTo(
  { installationId, repository, number }: ReReviewIntake,
  { github, deadline }: AdmissionContext,
  text: string,
): Promise<string> {
  try {
    await withinDeadline(
      (async () => {
        const token = await github.installationToken(
          installationId,
          repository.id,
          ACKNOWLEDGEMENT_PERMISSIONS,
        );
        await github.createIssueComment(
          token,
          repository.fullName,
          number,
          `${COMMAND_QUOTE}\n\n${text}`,
        );
      })(),
      deadline,
    );
    return "posted";
  } catch (error) {
    return `failed: ${error instanceof Error ? error.message : "unknown error"}`;
  }
}
