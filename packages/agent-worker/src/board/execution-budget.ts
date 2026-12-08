import { AttemptError, AttemptStopped, fixThenResume, ModelCallFailed } from "./attempt.ts";
import { type HeldTask, refusalOf } from "./board-client.ts";
import { keepClaim } from "./claims.ts";
import { storeAndComplete } from "./settlement.ts";
import type { Binding, Subject } from "./task-type.ts";
import {
  type ClaimedTask,
  type Consideration,
  errorText,
  issues,
  pause,
  type WorkerContext,
} from "./worker-context.ts";

const REASON_MAX = 1_000;
const SETTLED_REFUSALS = [
  "key-refused",
  "role-refused",
  "hub-misconfigured",
  "claim-lost",
  "budget-spent",
] as const;

interface OpenAttempt {
  attemptId: string;
  sessions: string[];
}

const stopOf = (signal: AbortSignal) =>
  signal.reason instanceof AttemptStopped
    ? signal.reason
    : new AttemptStopped("stopping", errorText(signal.reason));

export async function execute<Request, S extends Subject, Output, Result>(
  worker: WorkerContext<Request, S, Output, Result>,
  claim: ClaimedTask,
  request: Request,
): Promise<Consideration> {
  const { board, type, log } = worker;
  const { kind, names } = type;
  const { taskId, epoch } = claim;
  const held: HeldTask = { taskId, epoch };
  const subject = type.subject(taskId, request);
  log(
    `task ${taskId} claimed (epoch ${epoch}, lease until ${new Date(claim.until).toISOString()}, deadline ${new Date(claim.deadlineAt).toISOString()})`,
  );
  const kept = keepClaim(worker, claim);
  const { signal } = kept.abort;
  worker.hold(kept.abort);
  let open: OpenAttempt | null = null;

  const release = async (reason: string): Promise<Consideration> => {
    await board.release({ ...held, cause: "paused", reason: reason.slice(0, REASON_MAX) });
    log(`task ${taskId} released, for any ${names.worker} to take: ${reason}`);
    return { outcome: "released", reason };
  };
  const endOpen = async (outcome: "transient" | "released" | "failed", cause: string) => {
    if (!open) return;
    const { attemptId, sessions } = open;
    open = null;
    await board.endAttempt({ ...held, attemptId, outcome, cause, sessions });
    log(`task ${taskId} ${attemptId} ended ${outcome}: ${cause}`);
  };
  const settleRefusal = (error: unknown): Consideration | null => {
    const refusal = refusalOf(error);
    if (!refusal) return null;
    if (refusal.code === "claim-lost") return lost(refusal.reason);
    if (refusal.code === "budget-spent") {
      log(`task ${taskId} stopped: ${refusal.reason}; the hub failed the task`);
      return { outcome: "failed", reason: refusal.reason };
    }
    worker.haltOnRefusal(refusal);
    return { outcome: "halted", reason: refusal.message };
  };
  const lost = (reason: string): Consideration => {
    const attemptId = open?.attemptId ?? null;
    log(`task ${taskId} ${attemptId ?? "claim"} stopped (${reason}); nothing accepted`);
    return { outcome: "claim-lost", attemptId, reason };
  };
  const stopped = async (): Promise<Consideration> => {
    const stop = stopOf(signal);
    if (stop.why === "claim-lost") return lost(stop.message);
    if (stop.why === "refused" && stop.refusal) {
      return settleRefusal(stop.refusal) ?? lost(stop.message);
    }
    if (stop.why === "deadline") {
      const reason = `${kind} deadline passed; the hub fails the task at its deadline`;
      log(`task ${taskId} stopped: ${reason}`);
      return { outcome: "failed", reason };
    }
    await endOpen("released", stop.message);
    return release(stop.message);
  };

  try {
    const check = await worker.modelReady(signal);
    if (signal.aborted) return await stopped();
    if (check && "refused" in check) {
      const { refused } = check;
      const released = await release(`${refused.kind}: ${refused.message}`);
      worker.halt(refused.kind, refused.message, fixThenResume(refused.fix));
      return released;
    }
    if (check) return await release(`the model API cannot serve the model: ${check.unavailable}`);

    for (;;) {
      if (signal.aborted) return await stopped();
      const started = await board.startAttempt(held);
      const attempt: OpenAttempt = { attemptId: started.attemptId, sessions: [] };
      open = attempt;
      const { attemptId, sessions } = attempt;
      log(
        `task ${taskId} ${attemptId} started (attempt ${started.budget.counted} of up to ${started.budget.maxAttempts})`,
      );
      let output: Output | null = null;
      let cause = "";
      try {
        output = await worker.run({
          request,
          taskId,
          epoch,
          attemptId,
          signal,
          recordSession: (sessionId) => {
            if (!sessions.includes(sessionId)) sessions.push(sessionId);
          },
        });
      } catch (error) {
        if (!signal.aborted) {
          if (refusalOf(error, ...SETTLED_REFUSALS)) throw error;
          const repository = refusalOf(error, "repository-refused");
          const check = error instanceof ModelCallFailed ? await worker.modelReady(signal) : null;
          const failure = repository
            ? new AttemptError("access-refused", repository.message)
            : error instanceof AttemptError
              ? error
              : check && "refused" in check
                ? check.refused
                : null;
          if (failure) {
            const reason = `${failure.kind}: ${failure.message}`.slice(0, REASON_MAX);
            await endOpen("failed", reason);
            await board.fail({ ...held, reason });
            log(`task ${taskId} failed: ${reason}`);
            if (failure.kind !== "access-refused") {
              worker.halt(failure.kind, failure.message.slice(0, 300), fixThenResume(failure.fix));
            }
            return { outcome: "failed", reason };
          }
          if (check && "unavailable" in check) {
            const reason = `the model API cannot serve the model: ${check.unavailable}`;
            await endOpen("released", reason);
            return await release(reason);
          }
          cause = `${kind} analysis could not finish: ${errorText(error)}`;
        }
      }
      if (signal.aborted) return await stopped();

      if (output !== null) {
        const binding = { ...subject, attemptId } as Binding<S>;
        let result: Result | null = null;
        try {
          result = type.bind(output, binding);
        } catch (error) {
          cause = `${kind} analysis produced an invalid ${names.result}: ${issues(error, names.result)}`;
        }
        if (result !== null) {
          const settled = await storeAndComplete(worker, held, attemptId, result);
          if ("stored" in settled) {
            open = null;
            return { outcome: "completed", attemptId, stored: settled.stored };
          }
          cause = settled.refused;
        }
      }
      await endOpen("transient", cause.slice(0, REASON_MAX));
      if (worker.retryDelayMs > 0) await pause(worker.retryDelayMs, signal);
    }
  } catch (error) {
    const settled = settleRefusal(error);
    if (settled) return settled;
    const reason = `the attempt stopped unexpectedly: ${errorText(error)}`;
    log(`task ${taskId} ${reason}`);
    await board
      .release({ ...held, cause: "transient", reason })
      .catch((failure: unknown) =>
        log(`task ${taskId} not released (${errorText(failure)}); its lease runs out`),
      );
    return { outcome: "released", reason };
  } finally {
    kept.stop();
    worker.hold(null);
  }
}
