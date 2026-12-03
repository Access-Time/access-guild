import { parseReviewTaskText, type ReviewRequest } from "@access-guild/contracts";
import type { Board, MessageView } from "@vercel/board";
import type { BridgeConfig } from "./admission.ts";
import { GitHubApp, type ReactionContent } from "./github-app.ts";

/**
 * PR reactions show a review's progress on GitHub: 👀 while the reviewer holds the task, then the
 * verdict's reaction once its review is published. Each one replaces the bridge's others, so the
 * PR shows one at a time, for its latest review. They are a courtesy, not a record: Board's
 * publication record and the GitHub review are the record. Every reaction call is best effort,
 * and a failure is logged, never a failed claim or publication.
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

/** One reaction change on a PR, with its own installation token; throws what GitHub answered. */
export async function changePullRequestReactions(
  request: Pick<ReviewRequest, "repository" | "pullRequest">,
  change: { remove?: readonly ReactionContent[]; add: ReactionContent },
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
  await github.addPullRequestReaction(token, repository, number, change.add);
}

/**
 * Puts 👀 on the PR of a review task the reviewer just claimed. Only a review task this bridge's
 * producer admitted, and still claimed, gets one; anything else is ignored. Never throws.
 */
export async function reactToClaim(
  taskId: string,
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
  try {
    const [producer, { message: root }] = await Promise.all([
      context.producerActor(),
      context.board.thread(taskId, { limit: 1 }),
    ]);
    if (!isBridgeReviewTask(root, context.channel, producer)) {
      return note("ignored", { reason: "not a review task this bridge admitted" });
    }
    if (root.task?.state !== "claimed") {
      return note("ignored", { reason: `task is ${root.task?.state}, not claimed` });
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
