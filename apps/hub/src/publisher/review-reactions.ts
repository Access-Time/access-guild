import type { GitHubPullRequest } from "@access-guild/contracts/subjects/github-pull-request";
import type { Doc } from "../../convex/_generated/dataModel.js";
import type { GitHubApp, ReactionContent } from "../github/github-app.ts";
import type { GitHubSession, PublicationLog } from "./publication-target.ts";

export const REVIEW_REACTION_DEADLINE_MS = 10_000;

const REVIEWING_REACTION: ReactionContent = "eyes";

const VERDICT_REACTIONS = {
  PASS: "+1",
  FAIL: "-1",
  INCOMPLETE: "confused",
} as const satisfies Record<string, ReactionContent>;

const REVIEW_REACTIONS: readonly ReactionContent[] = [
  REVIEWING_REACTION,
  ...Object.values(VERDICT_REACTIONS),
];

const REACTION_PERMISSIONS = { pull_requests: "write" } as const;

type PullRequestOf = Pick<GitHubPullRequest, "repository" | "pullRequest">;

export type ReviewReactionTrigger = "claimed" | "failed";

export type ReactionTask = Pick<Doc<"tasks">, "kind" | "state" | "supersededBy" | "request"> & {
  taskId: string;
};

export async function setVerdictReaction(
  session: GitHubSession,
  request: PullRequestOf,
  verdict: keyof typeof VERDICT_REACTIONS,
): Promise<ReactionContent> {
  const reaction = VERDICT_REACTIONS[verdict];
  await changeReactions(session, request, { remove: REVIEW_REACTIONS, add: reaction });
  return reaction;
}

export async function reactToReviewTask(
  task: ReactionTask,
  trigger: ReviewReactionTrigger,
  { github, log }: { github: () => GitHubApp; log: PublicationLog },
): Promise<void> {
  const note = (outcome: string, details: Record<string, unknown> = {}) =>
    log({
      event: "review-reaction",
      reaction: REVIEWING_REACTION,
      trigger,
      outcome,
      taskId: task.taskId,
      ...details,
    });
  const skip = skipReason(task, trigger);
  if (skip !== undefined) {
    note("ignored", { reason: skip });
    return;
  }
  try {
    const session = await reactionSession(github(), task.request.subject);
    await changeReactions(
      session,
      task.request.subject,
      trigger === "claimed"
        ? { remove: REVIEW_REACTIONS, add: REVIEWING_REACTION }
        : { remove: [REVIEWING_REACTION] },
    );
    note(trigger === "claimed" ? "reacted" : "withdrawn");
  } catch (error) {
    note("failed", { reason: error instanceof Error ? error.message : "unknown error" });
  }
}

function skipReason(task: ReactionTask, trigger: ReviewReactionTrigger): string | undefined {
  if (task.kind !== "review") return "not a review task";
  if (trigger === "claimed") {
    return task.state === "claimed" || task.state === "ready"
      ? undefined
      : `task is ${task.state}, not under review`;
  }
  if (task.state !== "failed") return `task is ${task.state}, not failed`;
  if (task.supersededBy !== undefined) {
    return "task was superseded; the newer head's review shows";
  }
  return undefined;
}

async function reactionSession(github: GitHubApp, request: PullRequestOf): Promise<GitHubSession> {
  const installation = await github.repositoryInstallationGrant(request.repository.fullName);
  const token = await github.installationToken(
    installation.id,
    request.repository.id,
    REACTION_PERMISSIONS,
  );
  return { github, token };
}

async function changeReactions(
  { github, token }: GitHubSession,
  request: PullRequestOf,
  change: { remove: readonly ReactionContent[]; add?: ReactionContent },
): Promise<void> {
  const repository = request.repository.fullName;
  const number = request.pullRequest.number;
  const removed = change.remove.filter((content) => content !== change.add);
  if (removed.length > 0) {
    const bot = await github.botLogin();
    for (const content of removed) {
      const own = await github.ownPullRequestReactions(token, repository, number, content, bot);
      for (const id of own) await github.deletePullRequestReaction(token, repository, number, id);
    }
  }
  if (change.add) await github.addPullRequestReaction(token, repository, number, change.add);
}
