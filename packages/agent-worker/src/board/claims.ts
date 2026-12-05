import { BoardError, type ClaimedTask, type MessageView } from "@vercel/board";
import { AttemptStopped } from "./attempt.ts";
import type { Subject } from "./task-type.ts";
import { type AsOwner, errorText, type WorkerContext } from "./worker-context.ts";

export function untrusted(
  task: MessageView,
  channel: string,
  trustedProducer: string,
  kind: string,
): string | null {
  if (!task.task) return "not a task";
  if (task.channel !== channel) return `channel ${task.channel} is not the ${kind} channel`;
  if (task.task.by !== trustedProducer) {
    return `producer ${task.task.by} is not the trusted producer`;
  }
  if (task.from !== null) return "root was imported by sync, not written on Board";
  if (task.re !== null) return "not a thread root";
  if (task.labels.kind !== kind) return `not labelled kind=${kind}`;
  return null;
}

export function keepClaim<Request, S extends Subject, Output, Result>(
  worker: WorkerContext<Request, S, Output, Result>,
  claim: ClaimedTask,
  deadlineAt: number,
) {
  const { leaseSeconds, renewIntervalMs, log } = worker;
  const { kind } = worker.type;
  const abort = new AbortController();
  let until = Date.parse(claim.until);
  const renewEvery = () => renewIntervalMs ?? Math.max(Math.max(until - Date.now(), 0) / 3, 1_000);
  let renewAt = Date.now() + renewEvery();
  let timer: NodeJS.Timeout | undefined;
  const end = (stop: AttemptStopped) => {
    if (abort.signal.aborted) return;
    log(`task ${claim.task.id} ${stop.message}; stopping the attempt`);
    abort.abort(stop);
  };
  const tick = async () => {
    if (abort.signal.aborted) return;
    if (Date.now() >= deadlineAt) {
      return end(new AttemptStopped("deadline", `${kind} deadline passed`));
    }
    if (Date.now() >= renewAt) {
      try {
        until = Date.parse((await claim.renew(leaseSeconds)).until);
        log(
          `task ${claim.task.id} lease renewed while working (until ${new Date(until).toISOString()})`,
        );
      } catch (error) {
        if (error instanceof BoardError && error.code === "claim_lost") {
          return end(new AttemptStopped("claim-lost", `claim lost: ${error.message}`));
        }
        if (Date.now() >= until) {
          return end(
            new AttemptStopped("claim-lost", "claim lost: lease expired while renewal failed"),
          );
        }
        log(`task ${claim.task.id} renewal failed, retrying: ${errorText(error)}`);
      }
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

export function stillOwner(claim: ClaimedTask, asOwner: AsOwner, leaseSeconds: number) {
  return asOwner(() => claim.renew(leaseSeconds));
}
