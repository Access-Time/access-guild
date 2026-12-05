import { parseReviewTaskText, type ReviewRequest } from "@access-guild/contracts";
import { REVIEW_TASK_KIND, SUPERSEDED_BY_LABEL } from "@access-guild/contracts/pull-request-task";
import type { Board, MessageView } from "@vercel/board";
import type { BridgeConfig } from "./admission.ts";
import { GitHubApp, type ReactionContent } from "./github-app.ts";
import { isBridgeTask } from "./supersession.ts";

export const REVIEWING_REACTION: ReactionContent = "eyes";

const VERDICT_REACTIONS = {
  PASS: "+1",
  FAIL: "-1",
  INCOMPLETE: "confused",
} as const satisfies Record<string, ReactionContent>;

export type ReviewVerdict = keyof typeof VERDICT_REACTIONS;

export const REVIEW_REACTIONS: readonly ReactionContent[] = [
  REVIEWING_REACTION,
  ...Object.values(VERDICT_REACTIONS),
];

export function verdictReaction(verdict: ReviewVerdict): ReactionContent {
  return VERDICT_REACTIONS[verdict];
}

const REACTION_PERMISSIONS = { pull_requests: "write" } as const;
const DEFAULT_DEADLINE_MS = 10_000;

const isBridgeReviewTask = (root: MessageView, channel: string, producer: string) =>
  isBridgeTask(root, channel, producer, REVIEW_TASK_KIND);

export interface ReactionOptions {
  channel: string;
  config: () => BridgeConfig;
  producerActor: () => Promise<string>;
  githubFetch?: typeof fetch;
  log?: (entry: Record<string, unknown>) => void;
  deadlineMs?: number;
}

export async function changePullRequestReactions(
  request: Pick<ReviewRequest, "repository" | "pullRequest">,
  change: { remove?: readonly ReactionContent[]; add?: ReactionContent },
  config: BridgeConfig,
  options: Pick<ReactionOptions, "githubFetch" | "deadlineMs">,
): Promise<void> {
  const github = new GitHubApp({
    apiUrl: config.githubApiUrl,
    appId: config.appId,
    privateKey: config.privateKey,
    signal: AbortSignal.timeout(options.deadlineMs ?? DEFAULT_DEADLINE_MS),
    ...(options.githubFetch ? { fetch: options.githubFetch } : {}),
  });
  const repository = request.repository.fullName;
  const number = request.pullRequest.number;
  const installation = await github.repositoryInstallationGrant(repository);
  const token = await github.installationToken(
    installation.id,
    request.repository.id,
    REACTION_PERMISSIONS,
  );
  const removed = (change.remove ?? []).filter((content) => content !== change.add);
  if (removed.length > 0) {
    const bot = await github.botLogin();
    for (const content of removed) {
      const own = await github.ownPullRequestReactions(token, repository, number, content, bot);
      for (const id of own) await github.deletePullRequestReaction(token, repository, number, id);
    }
  }
  if (change.add) await github.addPullRequestReaction(token, repository, number, change.add);
}

export async function reactToClaim(
  taskId: string,
  epoch: number,
  context: ReactionOptions & { board: Board },
): Promise<"reacted" | "ignored" | "failed"> {
  const log = context.log ?? ((entry) => console.info(JSON.stringify(entry)));
  const note = (
    outcome: "reacted" | "ignored" | "failed",
    details: Record<string, unknown> = {},
  ) => {
    log({ event: "review-reaction", reaction: REVIEWING_REACTION, outcome, taskId, ...details });
    return outcome;
  };
  if (epoch > 1) {
    return note("ignored", { reason: `claim ${epoch} of the task; its first claim put 👀` });
  }
  try {
    const [producer, { message: root }] = await Promise.all([
      context.producerActor(),
      context.board.thread(taskId, { limit: 1 }),
    ]);
    if (!isBridgeReviewTask(root, context.channel, producer)) {
      return note("ignored", { reason: "not a review task this bridge admitted" });
    }
    if (root.task?.state !== "claimed" && root.task?.state !== "ready") {
      return note("ignored", { reason: `task is ${root.task?.state}, not under review` });
    }
    const request = parseReviewTaskText(root.text);
    await changePullRequestReactions(
      request,
      { remove: REVIEW_REACTIONS, add: REVIEWING_REACTION },
      context.config(),
      context,
    );
    return note("reacted", {
      repository: request.repository.fullName,
      pullRequest: request.pullRequest.number,
    });
  } catch (error) {
    return note("failed", { reason: error instanceof Error ? error.message : String(error) });
  }
}

export async function withdrawClaimReaction(
  taskId: string,
  context: ReactionOptions & { board: Board },
): Promise<"withdrawn" | "ignored" | "failed"> {
  const log = context.log ?? ((entry) => console.info(JSON.stringify(entry)));
  const note = (
    outcome: "withdrawn" | "ignored" | "failed",
    details: Record<string, unknown> = {},
  ) => {
    log({ event: "review-reaction", reaction: REVIEWING_REACTION, outcome, taskId, ...details });
    return outcome;
  };
  try {
    const [producer, { message: root }] = await Promise.all([
      context.producerActor(),
      context.board.thread(taskId, { limit: 1 }),
    ]);
    if (!isBridgeReviewTask(root, context.channel, producer)) {
      return note("ignored", { reason: "not a review task this bridge admitted" });
    }
    if (root.task?.state !== "failed") {
      return note("ignored", { reason: `task is ${root.task?.state}, not failed` });
    }
    if (root.labels[SUPERSEDED_BY_LABEL] !== undefined) {
      return note("ignored", { reason: "task was superseded; the newer head's review shows" });
    }
    const request = parseReviewTaskText(root.text);
    await changePullRequestReactions(
      request,
      { remove: [REVIEWING_REACTION] },
      context.config(),
      context,
    );
    return note("withdrawn", {
      repository: request.repository.fullName,
      pullRequest: request.pullRequest.number,
    });
  } catch (error) {
    return note("failed", { reason: error instanceof Error ? error.message : String(error) });
  }
}
