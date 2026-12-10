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

  const supersession = await supersedeBehindCurrentHead(
    intake,
    token,
    new Map([["review", [...admitted.otherVersions, admitted.task]]]),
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

function acknowledge(intake: ReReviewIntake, context: AdmissionContext): Promise<string> {
  return asApp(intake, context, "eyes", (token) =>
    context.github.addIssueCommentReaction(
      token,
      intake.repository.fullName,
      intake.command.commentId,
      "eyes",
    ),
  );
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

function replyTo(intake: ReReviewIntake, context: AdmissionContext, text: string): Promise<string> {
  return asApp(intake, context, "posted", (token) =>
    context.github.createIssueComment(
      token,
      intake.repository.fullName,
      intake.number,
      `${COMMAND_QUOTE}\n\n${text}`,
    ),
  );
}

async function asApp(
  { installationId, repository }: ReReviewIntake,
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
