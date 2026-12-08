import type { Doc, Id } from "../../convex/_generated/dataModel.js";
import type { DatabaseWriter } from "../../convex/_generated/server.js";
import type { DeliveryOutcome } from "./publication.ts";
import type { PublicationTask } from "./publication-target.ts";

export const MAX_DELIVERY_ATTEMPTS = 5;
export const DELIVERY_GUARD_MS = 2 * 60_000;

const BACKOFF_MS = [30_000, 2 * 60_000, 10 * 60_000, 30 * 60_000];

export type Publisher = {
  db: DatabaseWriter;
  now: number;
  scheduleDelivery: (task: Id<"tasks">, deliveryAttempt: number, delayMs: number) => Promise<void>;
};

export type StartedDelivery =
  | { status: "started"; task: PublicationTask & { taskId: Id<"tasks">; report: Id<"_storage"> } }
  | { status: "skipped"; reason: string };

type CompletedTask = Doc<"tasks"> & { result: NonNullable<Doc<"tasks">["result"]> };

export async function startDelivery(
  { db, now }: Pick<Publisher, "db" | "now">,
  taskId: Id<"tasks">,
  deliveryAttempt: number,
): Promise<StartedDelivery> {
  const task = await pendingPublication(db, taskId);
  if (task === null) return { status: "skipped", reason: "no publication is pending" };
  const { epoch } = task.result;
  if ((await lockRow(db, task, deliveryAttempt)) !== null) {
    return {
      status: "skipped",
      reason: `another run owns delivery attempt ${deliveryAttempt}`,
    };
  }
  await db.insert("publications", {
    task: taskId,
    epoch,
    attempt: deliveryAttempt,
    status: "started",
    at: now,
  });
  await db.patch(taskId, { publication: { status: "pending", deliveryAttempts: deliveryAttempt } });
  await db.insert("taskEvents", {
    task: taskId,
    type: "delivery-started",
    epoch,
    at: now,
    data: { deliveryAttempt },
  });
  return {
    status: "started",
    task: {
      taskId,
      kind: task.kind,
      request: task.request,
      result: { sha256: task.result.sha256, attempt: task.result.attempt },
      report: task.result.report,
      ...(task.supersededBy === undefined ? {} : { supersededBy: task.supersededBy }),
    },
  };
}

export async function endDelivery(
  publisher: Publisher,
  taskId: Id<"tasks">,
  deliveryAttempt: number,
  outcome: DeliveryOutcome,
): Promise<void> {
  const task = await pendingPublication(publisher.db, taskId);
  if (task === null) return;
  const row = await lockRow(publisher.db, task, deliveryAttempt);
  if (row === null || row.status !== "started") return;
  await closeDelivery(publisher, task, deliveryAttempt, outcome);
}

export async function guardDelivery(
  publisher: Publisher,
  taskId: Id<"tasks">,
  deliveryAttempt: number,
): Promise<void> {
  const task = await pendingPublication(publisher.db, taskId);
  if (task === null) return;
  const row = await lockRow(publisher.db, task, deliveryAttempt);
  if (row !== null && row.status !== "started") return;
  await closeDelivery(publisher, task, deliveryAttempt, {
    status: "unavailable",
    reason: `delivery attempt ${deliveryAttempt} did not end within ${DELIVERY_GUARD_MS / 60_000} minutes`,
  });
}

async function closeDelivery(
  { db, now, scheduleDelivery }: Publisher,
  task: CompletedTask,
  deliveryAttempt: number,
  outcome: DeliveryOutcome,
): Promise<void> {
  const { epoch } = task.result;
  const row = await lockRow(db, task, deliveryAttempt);
  if (row === null) {
    await db.insert("publications", {
      task: task._id,
      epoch,
      attempt: deliveryAttempt,
      status: outcome.status,
      at: now,
      endedAt: now,
    });
  } else {
    await db.patch(row._id, { status: outcome.status, endedAt: now });
  }
  const log = (type: Doc<"taskEvents">["type"], data: Record<string, unknown>) =>
    db.insert("taskEvents", { task: task._id, type, epoch, at: now, data });
  const deliveryAttempts = deliveryAttempt;
  switch (outcome.status) {
    case "published":
      await db.patch(task._id, {
        publication: { status: "published", deliveryAttempts, delivered: outcome.delivered },
      });
      await log("delivery-ended", { deliveryAttempt, status: "published" });
      await log("published", { deliveryAttempt, ...outcome.delivered });
      return;
    case "withheld":
    case "failed": {
      const { status, cause, reason } = outcome;
      await db.patch(task._id, { publication: { status, deliveryAttempts, cause, reason } });
      await log("delivery-ended", { deliveryAttempt, status, cause, reason });
      await log(status === "withheld" ? "withheld" : "publication-failed", { cause, reason });
      return;
    }
    case "unavailable": {
      await log("delivery-ended", {
        deliveryAttempt,
        status: "unavailable",
        cause: "unavailable",
        reason: outcome.reason,
      });
      if (deliveryAttempt >= MAX_DELIVERY_ATTEMPTS) {
        const reason = `${outcome.reason}; gave up after ${deliveryAttempt} delivery attempts`;
        await db.patch(task._id, {
          publication: { status: "failed", deliveryAttempts, cause: "unavailable", reason },
        });
        await log("publication-failed", { cause: "unavailable", reason });
        return;
      }
      await db.patch(task._id, {
        publication: {
          status: "pending",
          deliveryAttempts,
          cause: "unavailable",
          reason: outcome.reason,
        },
      });
      await scheduleDelivery(
        task._id,
        deliveryAttempt + 1,
        BACKOFF_MS[deliveryAttempt - 1] ?? BACKOFF_MS.at(-1) ?? 0,
      );
    }
  }
}

async function pendingPublication(
  db: DatabaseWriter,
  taskId: Id<"tasks">,
): Promise<CompletedTask | null> {
  const task = await db.get(taskId);
  if (task === null || task.state !== "completed" || task.result === undefined) return null;
  if (task.publication?.status !== "pending") return null;
  return { ...task, result: task.result };
}

function lockRow(db: DatabaseWriter, task: CompletedTask, deliveryAttempt: number) {
  return db
    .query("publications")
    .withIndex("by_task_epoch_attempt", (q) =>
      q.eq("task", task._id).eq("epoch", task.result.epoch).eq("attempt", deliveryAttempt),
    )
    .unique();
}
