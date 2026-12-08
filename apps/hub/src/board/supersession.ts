import type { TaskKind } from "@access-guild/contracts/agent-roles";
import type { Doc, Id } from "../../convex/_generated/dataModel.js";
import type { DatabaseReader, DatabaseWriter } from "../../convex/_generated/server.js";
import { endAttemptRecord, openAttempt } from "./attempt-history.ts";
import type { SubjectVersion } from "./subject-identity.ts";
import { subjectTasks } from "./task-admission.ts";

async function currentTask(
  db: DatabaseReader,
  kind: TaskKind,
  of: SubjectVersion,
): Promise<Doc<"tasks"> | undefined> {
  return (await subjectTasks(db, kind, of.subjectKey))
    .filter((task) => task.version === of.version)
    .sort((left, right) => (right.retry ?? 0) - (left.retry ?? 0))[0];
}

export async function supersedeTasks(
  db: DatabaseWriter,
  args: { kind: TaskKind; tasks: Id<"tasks">[]; version: string; now: number },
): Promise<Id<"tasks">[]> {
  const { kind, version, now } = args;
  const superseded: Id<"tasks">[] = [];
  for (const id of args.tasks) {
    const task = await db.get(id);
    if (task === null || task.kind !== kind || task.version === version) continue;
    superseded.push(id);
    const newer = await currentTask(db, kind, { subjectKey: task.subjectKey, version });
    const mark = { version, ...(newer === undefined ? {} : { task: newer._id }) };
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
      const reason = `superseded by version ${version}`;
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
