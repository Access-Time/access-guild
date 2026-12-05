import { createHash } from "node:crypto";
import type { Board, ClaimedTask } from "@vercel/board";
import { stillOwner } from "./claims.ts";
import type { AttemptRun } from "./task-records.ts";
import type { Binding, StoredResultRef, Subject } from "./task-type.ts";
import {
  type AsOwner,
  type Consideration,
  errorText,
  REASON_MAX,
  type WorkerContext,
} from "./worker-context.ts";

const SETTLED_WRITES = 3;

export async function accept<Request, S extends Subject, Output, Result>(
  worker: WorkerContext<Request, S, Output, Result>,
  claim: ClaimedTask,
  result: Result,
  attemptId: string,
  signal: AbortSignal,
  asOwner: AsOwner,
): Promise<boolean> {
  const { board, type, records, log, leaseSeconds } = worker;
  const { kind, names } = type;
  const taskId = claim.task.id;
  const owned = await stillOwner(claim, asOwner, leaseSeconds);
  if (!owned || signal.aborted) return false;
  log(`task ${taskId} lease renewed before storing the ${names.result} (until ${owned.until})`);
  const bytes = new TextEncoder().encode(`${JSON.stringify(result, null, 2)}\n`);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const file = await board.upload({
    data: bytes,
    name: `${kind}-${names.result}.json`,
    type: "application/json",
  });
  if (signal.aborted) return false;
  const reply = await board.reply(taskId, {
    text: `${type.summary(result)}\n\n${records.storedResultRecord(attemptId, sha256, { epoch: claim.epoch, until: owned.until })}`,
    attachments: [file],
    noSync: true,
  });
  const held = signal.aborted ? null : await stillOwner(claim, asOwner, leaseSeconds);
  if (!held || signal.aborted) return false;
  await board.reply(taskId, {
    text: records.confirmedResultRecord(attemptId, reply.id, {
      epoch: claim.epoch,
      until: held.until,
    }),
    noSync: true,
  });
  return complete(
    worker,
    claim,
    result,
    { message: reply.id, attachment: file.id, sha256 },
    asOwner,
  );
}

export async function complete<Request, S extends Subject, Output, Result>(
  worker: WorkerContext<Request, S, Output, Result>,
  claim: ClaimedTask,
  result: Result,
  stored: StoredResultRef,
  asOwner: AsOwner,
): Promise<boolean> {
  const { type, log } = worker;
  const { names } = type;
  const completed = await asOwner(() => claim.complete(type.completion(result, stored)));
  if (!completed) return false;
  log(
    `task ${claim.task.id} completed with ${names.result} ${stored.message} (${type.outcome(result)})`,
  );
  return true;
}

export async function block<Request, S extends Subject, Output, Result>(
  worker: WorkerContext<Request, S, Output, Result>,
  claim: ClaimedTask,
  binding: Binding<S>,
  run: AttemptRun,
  attempts: AttemptRun[],
  asOwner: AsOwner,
  lost: (attemptId: string) => Consideration,
): Promise<Consideration> {
  const { board, records, log, leaseSeconds } = worker;
  const taskId = claim.task.id;
  const question = run.cause ?? "";
  if (!(await stillOwner(claim, asOwner, leaseSeconds))) return lost(binding.attemptId);
  await board.reply(taskId, {
    text: records.attemptEnd(run, "Held for a person."),
    noSync: true,
  });
  const evidence = records.blockedEvidence(binding, question, attempts, await feedEnd(worker));
  await board.reply(taskId, { text: evidence, noSync: true });
  const held = await asOwner(() =>
    claim.block(question.slice(0, REASON_MAX), { kind: "needs_input" }),
  );
  if (!held) return lost(binding.attemptId);
  await recordSettled(worker, taskId, records.settledRecord("blocked", binding.attemptId, claim));
  log(`task ${taskId} blocked for a person: ${question}`);
  return { outcome: "blocked", question };
}

export async function feedEnd({
  board,
  channel,
}: {
  board: Board;
  channel: string;
}): Promise<string> {
  return (await board.poll({ channel, last: 1 })).cursor;
}

export async function recordSettled(
  { board, log }: { board: Board; log: (line: string) => void },
  taskId: string,
  text: string,
): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await board.reply(taskId, { text, noSync: true });
      return;
    } catch (error) {
      if (attempt >= SETTLED_WRITES) {
        log(
          `task ${taskId} settlement not recorded (${errorText(error)}); recovery reads the feed`,
        );
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 250 * attempt));
    }
  }
}
