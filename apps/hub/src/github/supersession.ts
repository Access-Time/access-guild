import type { Doc, Id } from "../../convex/_generated/dataModel.js";
import type { DatabaseReader, DatabaseWriter } from "../../convex/_generated/server.js";
import type { TaskKind } from "../../convex/schema.ts";
import { endAttemptRecord, openAttempt } from "../board/attempt-history.ts";
import type { PullRequestHead } from "./task-admission.ts";

async function currentTask(
  db: DatabaseReader,
  kind: TaskKind,
  of: PullRequestHead,
): Promise<Doc<"tasks"> | undefined> {
  const tasks = await db
    .query("tasks")
    .withIndex("by_repository_pr_kind", (q) =>
      q.eq("repository", of.repository).eq("pr", of.pr).eq("kind", kind),
    )
    .filter((q) => q.eq(q.field("head"), of.head))
    .collect();
  return tasks.sort((left, right) => (right.retry ?? 0) - (left.retry ?? 0))[0];
}

export async function supersedeTasks(
  db: DatabaseWriter,
  args: { kind: TaskKind; tasks: Id<"tasks">[]; head: string; now: number },
): Promise<Id<"tasks">[]> {
  const { kind, head, now } = args;
  const superseded: Id<"tasks">[] = [];
  for (const id of args.tasks) {
    const task = await db.get(id);
    if (task === null || task.kind !== kind || task.head === head) continue;
    superseded.push(id);
    const newer = await currentTask(db, kind, { repository: task.repository, pr: task.pr, head });
    const mark = { head, ...(newer === undefined ? {} : { task: newer._id }) };
    const event = {
      task: id,
      at: now,
      ...(task.claim === undefined ? {} : { agent: task.claim.agent, epoch: task.claim.epoch }),
    };
    if (task.supersededBy === undefined) {
      await db.patch(id, { supersededBy: mark });
      await db.insert("taskEvents", { ...event, type: "superseded", data: mark });
    }
    if (task.state === "ready" || task.state === "claimed") {
      const reason = `superseded by head ${head}`;
      const claim = task.claim;
      const open = claim === undefined ? null : await openAttempt(db, id, claim.epoch);
      if (claim !== undefined && open !== null) {
        await endAttemptRecord(db, {
          task: id,
          agent: claim.agent,
          epoch: claim.epoch,
          at: now,
          attemptId: open,
          outcome: "lost",
          cause: reason,
          sessions: [],
        });
      }
      await db.patch(id, { state: "canceled", claim: undefined });
      await db.insert("taskEvents", { ...event, type: "canceled", data: { reason } });
    }
  }
  return superseded;
}
