import type { Watcher } from "@vercel/board";
import type { PublicationKind, PublicationOptions } from "./publication.ts";
import { reviewPublication } from "./review-publication.ts";
import { walkthroughPublication } from "./walkthrough-publication.ts";

export const PUBLISHER_PROFILE = "publisher";

const PUBLICATION_KINDS: readonly PublicationKind[] = [reviewPublication, walkthroughPublication];

const TASK_EVENTS = new Set(["task.claimed", "task.failed", "task.completed"]);

export function publicationWatcher(options: PublicationOptions): Watcher {
  return {
    tail: options.channel,
    run: async ({ event, board }) => {
      if (!TASK_EVENTS.has(event.type)) return;
      const taskId = String((event.payload as { id: string }).id);
      const label =
        event.message?.labels.kind ??
        (await board.thread(taskId, { limit: 1 })).message.labels.kind;
      const kind = PUBLICATION_KINDS.find((entry) => entry.taskKind === label);
      if (!kind) return;
      const context = { ...options, board };
      if (event.type === "task.claimed") {
        await kind.onClaimed?.(taskId, (event.payload as { epoch: number }).epoch, context);
        return;
      }
      if (event.type === "task.failed") {
        await kind.onFailed?.(taskId, context);
        return;
      }
      const payload = event.payload as {
        epoch: number;
        result?: string | null;
        by: { actor: string };
      };
      const outcome = await kind.publish(
        {
          taskId,
          epoch: payload.epoch,
          result: payload.result ?? null,
          completedBy: payload.by.actor,
        },
        context,
      );
      if (outcome === "retrying" || outcome === "in-progress") {
        throw new Error(`publication of task ${taskId} is ${outcome}; Board runs it again`);
      }
    },
  };
}
