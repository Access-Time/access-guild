import { createHash } from "node:crypto";
import { BoardRefusal, type HeldTask, refusalOf } from "./board-client.ts";
import type { StoredResultRef, Subject } from "./task-type.ts";
import { errorText, type WorkerContext } from "./worker-context.ts";

const COMPLETE_TRIES = 4;

export type Settled = { stored: StoredResultRef } | { refused: string };

export async function storeAndComplete<Request, S extends Subject, Output, Result>(
  worker: WorkerContext<Request, S, Output, Result>,
  held: HeldTask,
  attemptId: string,
  result: Result,
): Promise<Settled> {
  const { board, type, log } = worker;
  const body = new TextEncoder().encode(`${JSON.stringify(result, null, 2)}\n`);
  const sha256 = createHash("sha256").update(body).digest("hex");
  const storageId = await board.uploadReport({ ...held, body });
  const completion = { ...held, attemptId, storageId, sha256, summary: type.completion(result) };
  for (let tries = 1; ; tries++) {
    try {
      await board.complete(completion);
      break;
    } catch (error) {
      const refused = refusalOf(error, "report-refused");
      if (refused)
        return { refused: `the hub refused the ${type.names.result}: ${refused.reason}` };
      if (error instanceof BoardRefusal || tries >= COMPLETE_TRIES) throw error;
      log(
        `task ${held.taskId} completion got no answer (${errorText(error)}); asking the hub again`,
      );
      await new Promise((resolve) => setTimeout(resolve, worker.completeRetryMs * tries));
    }
  }
  log(
    `task ${held.taskId} completed with ${type.names.result} ${storageId} (${type.outcome(result)})`,
  );
  return { stored: { storageId, sha256 } };
}
