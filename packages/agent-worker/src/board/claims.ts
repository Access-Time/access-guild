import { AttemptStopped } from "./attempt.ts";
import { refusalOf } from "./board-client.ts";
import type { Subject } from "./task-type.ts";
import { type ClaimedTask, errorText, type WorkerContext } from "./worker-context.ts";

const MIN_RENEW_EVERY_MS = 1_000;

export function keepClaim<Request, S extends Subject, Output, Result>(
  worker: WorkerContext<Request, S, Output, Result>,
  claim: ClaimedTask,
) {
  const { board, leaseMs, renewIntervalMs, log } = worker;
  const { kind } = worker.type;
  const { taskId, epoch, deadlineAt } = claim;
  const abort = new AbortController();
  let until = claim.until;
  const renewEvery = () =>
    renewIntervalMs ?? Math.max((until - Date.now()) / 3, MIN_RENEW_EVERY_MS);
  let renewAt = Date.now() + renewEvery();
  let timer: NodeJS.Timeout | undefined;
  const end = (stop: AttemptStopped) => {
    if (abort.signal.aborted) return;
    log(`task ${taskId} ${stop.message}; stopping the attempt`);
    abort.abort(stop);
  };
  const renew = async () => {
    try {
      until = (await board.renew({ taskId, epoch, leaseMs })).until;
      log(`task ${taskId} lease renewed while working (until ${new Date(until).toISOString()})`);
    } catch (error) {
      const refusal = refusalOf(error);
      if (refusal?.code === "claim-lost") {
        return end(new AttemptStopped("claim-lost", `claim lost: ${refusal.reason}`));
      }
      if (refusal?.code === "budget-spent") {
        return end(new AttemptStopped("deadline", `budget spent: ${refusal.reason}`));
      }
      if (refusal) return end(new AttemptStopped("refused", refusal.message, refusal));
      if (Date.now() >= until) {
        return end(
          new AttemptStopped("claim-lost", "claim lost: the lease ran out while renewal failed"),
        );
      }
      log(`task ${taskId} renewal failed, retrying: ${errorText(error)}`);
    }
  };
  const tick = async () => {
    if (abort.signal.aborted) return;
    if (Date.now() >= deadlineAt) {
      return end(new AttemptStopped("deadline", `${kind} deadline passed`));
    }
    if (Date.now() >= renewAt) {
      await renew();
      renewAt = Date.now() + renewEvery();
    }
    schedule();
  };
  const schedule = () => {
    if (abort.signal.aborted) return;
    const next = Math.min(renewAt, deadlineAt) - Date.now();
    timer = setTimeout(tick, Math.max(next, 0));
  };
  schedule();
  return { abort, stop: () => clearTimeout(timer) };
}
