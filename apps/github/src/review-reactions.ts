import { parseReviewTaskText, type ReviewRequest } from "@access-guild/contracts";
import { SUPERSEDED_BY_LABEL } from "@access-guild/contracts/review-task";
import type { Board, MessageView } from "@vercel/board";
import type { BridgeConfig } from "./admission.ts";
import { GitHubApp, type ReactionContent } from "./github-app.ts";

/**
 * PR reactions show a review's progress on GitHub: 👀 from the task's first claim while its review
 * is under way (a release for another claim, as when the model endpoint is unavailable, keeps
 * it), then the verdict's reaction once its review is published; a failed task loses its 👀. Each
 * one replaces the bridge's others, so the PR shows one at a time, for its latest review. They
 * are a courtesy, not a record: Board's publication record and the GitHub review are the record.
 * Every reaction call is best effort, and a failure is logged, never a failed claim or
 * publication.
 */
export const REVIEWING_REACTION: ReactionContent = "eyes";

const VERDICT_REACTIONS = {
  PASS: "+1",
  FAIL: "-1",
  INCOMPLETE: "confused",
} as const satisfies Record<string, ReactionContent>;

export type ReviewVerdict = keyof typeof VERDICT_REACTIONS;

/** Every reaction the bridge puts on a PR: a new one replaces all the others, so one shows. */
export const REVIEW_REACTIONS: readonly ReactionContent[] = [
  REVIEWING_REACTION,
  ...Object.values(VERDICT_REACTIONS),
];

/** The reaction that replaces 👀 once the verdict's review is published. */
export function verdictReaction(verdict: ReviewVerdict): ReactionContent {
  return VERDICT_REACTIONS[verdict];
}

/** The only permission a reaction token carries: PR reactions go with writing pull requests. */
const REACTION_PERMISSIONS = { pull_requests: "write" } as const;
const DEFAULT_DEADLINE_MS = 10_000;

/** Whether a Board message is the root of a review task this bridge's producer admitted. */
export function isBridgeReviewTask(root: MessageView, channel: string, producer: string): boolean {
  return (
    !!root.task &&
    root.re === null &&
    root.channel === channel &&
    root.labels.kind === "review" &&
    root.from === null &&
    root.task.by === producer
  );
}

export interface ReactionOptions {
  /** The review channel the watcher follows. */
  channel: string;
  /** Throws a `BridgeConfigError` naming what is missing; never echoes values. */
  config: () => BridgeConfig;
  /** The bridge producer's actor, the only one whose review tasks get reactions. */
  producerActor: () => Promise<string>;
  githubFetch?: typeof fetch;
  log?: (entry: Record<string, unknown>) => void;
  deadlineMs?: number;
}

/**
 * One reaction change on a PR, with its own installation token: removes the App's own reactions
 * of the kinds named, then adds one when asked. Throws what GitHub answered.
 */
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

/**
 * Puts 👀 on the PR of a review task the reviewer claimed for the first time (`epoch` 1). Only a
 * review task this bridge's producer admitted, still claimed or released for another claim, gets
 * one; anything else is ignored. A later claim of the same task makes no GitHub call: its first
 * claim put 👀 there, and nothing but its end removes it. Never throws.
 */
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

/**
 * Takes 👀 off the PR of a review task that failed: no review of it will be published. Only a
 * review task this bridge's producer admitted, still failed and not superseded, loses it; a
 * superseded task's PR shows the newer head's progress instead. Never throws.
 */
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
