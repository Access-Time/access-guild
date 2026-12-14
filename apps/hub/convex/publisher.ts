"use node";

import { v } from "convex/values";
import { loadPreviousReview } from "../src/board/previous-review.ts";
import { gitHubApp } from "../src/github/github-client.ts";
import { gitHubConfig } from "../src/github/github-config.ts";
import {
  type DeliveryOutcome,
  deliverPublication,
  PUBLICATION_DEADLINE_MS,
} from "../src/publisher/publication.ts";
import type { PublicationLog } from "../src/publisher/publication-target.ts";
import {
  REVIEW_REACTION_DEADLINE_MS,
  reactToReviewTask as react,
} from "../src/publisher/review-reactions.ts";
import { internal } from "./_generated/api.js";
import { internalAction } from "./_generated/server.js";

const log: PublicationLog = (entry) => console.info(JSON.stringify(entry));

export const deliver = internalAction({
  args: { taskId: v.id("tasks"), deliveryAttempt: v.number() },
  returns: v.null(),
  handler: async (ctx, { taskId, deliveryAttempt }) => {
    const started = await ctx.runMutation(internal.publications.startDelivery, {
      taskId,
      deliveryAttempt,
    });
    if (started.status === "skipped") {
      log({
        event: "delivery",
        taskId,
        deliveryAttempt,
        outcome: "skipped",
        reason: started.reason,
      });
      return null;
    }
    const { report, ...task } = started.task;
    const outcome: DeliveryOutcome = await deliverPublication(task, {
      file: await ctx.storage.get(report),
      config: () => gitHubConfig(process.env),
      github: (config) => gitHubApp(config, AbortSignal.timeout(PUBLICATION_DEADLINE_MS)),
      log,
      previousReview: async () =>
        loadPreviousReview(
          await ctx.runQuery(internal.board.previousReviewSource, { taskId }),
          (id) => ctx.storage.get(id),
        ),
    });
    log({ event: "delivery", kind: task.kind, taskId, deliveryAttempt, ...outcomeLog(outcome) });
    await ctx.runMutation(internal.publications.endDelivery, { taskId, deliveryAttempt, outcome });
    return null;
  },
});

function outcomeLog(outcome: DeliveryOutcome): Record<string, unknown> {
  const { status, ...details } = outcome;
  return { outcome: status, ...("delivered" in details ? details.delivered : details) };
}

export const reactToReviewTask = internalAction({
  args: { taskId: v.id("tasks"), trigger: v.union(v.literal("claimed"), v.literal("failed")) },
  returns: v.null(),
  handler: async (ctx, { taskId, trigger }) => {
    const task = await ctx.runQuery(internal.publications.reactionTarget, { taskId });
    if (task === null) return null;
    await react(task, trigger, {
      github: () =>
        gitHubApp(gitHubConfig(process.env), AbortSignal.timeout(REVIEW_REACTION_DEADLINE_MS)),
      log,
    });
    return null;
  },
});
