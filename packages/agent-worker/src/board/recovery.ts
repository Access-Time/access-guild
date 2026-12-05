import { createHash } from "node:crypto";
import { type AttemptRun, type StoredResult, sameValue } from "./task-records.ts";
import type { Subject } from "./task-type.ts";
import { issues, type WorkerContext } from "./worker-context.ts";

export async function storedResultProblem<Request, S extends Subject, Output, Result>(
  worker: WorkerContext<Request, S, Output, Result>,
  stored: StoredResult,
  attempts: AttemptRun[],
  subject: S,
): Promise<{ problem: string } | { result: Result }> {
  const { board, type } = worker;
  const { names } = type;
  const run = attempts.find((attempt) => attempt.attemptId === stored.attemptId);
  if (!run) return { problem: "its attempt is not recorded in this task's execution budget" };
  const snapshot = type.snapshot(subject);
  if (!snapshot || !sameValue(run.snapshot, snapshot)) {
    return { problem: `its attempt ${names.worked} another ${names.snapshot}` };
  }
  if (!(Date.parse(stored.storedAt) < Date.parse(stored.leaseUntil))) {
    return { problem: "it was stored after its claim's lease ended, by a stale owner" };
  }
  if (!stored.confirmed) {
    return {
      problem:
        "its claim never confirmed holding the task after storing it, so it may have been stored by a stale owner after the claim was released, held, canceled or taken over",
    };
  }
  const bytes = new Uint8Array(await (await board.download(stored.attachment)).arrayBuffer());
  if (createHash("sha256").update(bytes).digest("hex") !== stored.sha256) {
    return { problem: "its attachment does not match the digest recorded when it was stored" };
  }
  let result: Result;
  try {
    result = type.parseResult(JSON.parse(new TextDecoder().decode(bytes)));
  } catch (error) {
    return { problem: `the ${names.result} contract rejects it: ${issues(error, names.result)}` };
  }
  if (!sameValue(type.bindingOf(result), { ...subject, attemptId: stored.attemptId })) {
    return { problem: `it is bound to another task, attempt or ${names.snapshot}` };
  }
  return { result };
}
