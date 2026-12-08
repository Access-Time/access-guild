import type { TaskKind } from "@access-guild/contracts/agent-roles";
import type { TaskRequest } from "@access-guild/contracts/task-request";
import type { Doc, Id } from "../../convex/_generated/dataModel.js";
import type { DatabaseReader } from "../../convex/_generated/server.js";
import { type AgentIdentity, checkTaskRole } from "../agents/agent-access.ts";
import { endAttemptRecord, openAttempt } from "./attempt-history.ts";
import type { BoardMutation, BoardRead } from "./board-mutation.ts";
import { type HeldTask, holdTask, taskById } from "./held-task.ts";
import { refuse } from "./refusal.ts";
import type { CheckedReport } from "./report-check.ts";

export type CompletionInput = {
  taskId: Id<"tasks">;
  epoch: number;
  attemptId: string;
  storageId: Id<"_storage">;
  sha256: string;
};

export type CompletionTarget =
  | { status: "completed" }
  | { status: "held"; kind: TaskKind; request: TaskRequest };

export async function completionTarget(
  board: BoardRead,
  agent: AgentIdentity,
  input: CompletionInput,
): Promise<CompletionTarget> {
  if (await completedBy(board.db, agent, input)) return { status: "completed" };
  const task = await heldAttempt(board, agent, input);
  return { status: "held", kind: task.kind, request: task.request };
}

export async function completeTask(
  board: BoardMutation,
  agent: AgentIdentity,
  input: CompletionInput & CheckedReport,
): Promise<void> {
  if (await completedBy(board.db, agent, input)) return;
  const task = await heldAttempt(board, agent, input);
  const { epoch } = task.claim;
  const event = { task: task._id, agent: agent.id, epoch, at: board.now };
  await board.db.patch(task._id, {
    state: "completed",
    claim: undefined,
    result: {
      report: input.storageId,
      sha256: input.sha256,
      attempt: input.attemptId,
      epoch,
      ...(input.review === undefined ? {} : { review: input.review }),
    },
    publication: { status: "pending", deliveryAttempts: 0 },
  });
  await endAttemptRecord(board.db, {
    ...event,
    attemptId: input.attemptId,
    outcome: "completed",
    sessions: input.sessions,
  });
  await board.db.insert("taskEvents", {
    ...event,
    type: "completed",
    data: { attemptId: input.attemptId, report: input.storageId, sha256: input.sha256 },
  });
  await board.db.insert("taskEvents", { ...event, type: "publication-pending" });
  await board.schedulePublication(task._id);
}

async function heldAttempt(
  board: BoardRead,
  agent: AgentIdentity,
  input: CompletionInput,
): Promise<HeldTask> {
  const task = await holdTask(board, agent, input);
  const open = await openAttempt(board.db, task._id, task.claim.epoch);
  if (open !== input.attemptId) {
    refuse("report-refused", `attempt ${input.attemptId} is not the open attempt`);
  }
  return task;
}

async function completedBy(
  db: DatabaseReader,
  agent: AgentIdentity,
  input: CompletionInput,
): Promise<boolean> {
  const task = await taskById(db, input.taskId);
  checkTaskRole(agent, task.kind);
  if (task.state !== "completed" || !sameResult(task.result, input)) return false;
  const completed = await db
    .query("taskEvents")
    .withIndex("by_task", (q) => q.eq("task", task._id))
    .order("desc")
    .filter((q) => q.eq(q.field("type"), "completed"))
    .first();
  return completed?.agent === agent.id;
}

function sameResult(result: Doc<"tasks">["result"], input: CompletionInput): boolean {
  return (
    result !== undefined &&
    result.epoch === input.epoch &&
    result.report === input.storageId &&
    result.sha256 === input.sha256
  );
}
