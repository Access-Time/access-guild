import { BoardError, type ClaimedTask } from "@vercel/board";
import { AttemptError, AttemptStopped, fixThenResume, ModelCallFailed } from "./attempt.ts";
import { keepClaim, stillOwner } from "./claims.ts";
import { storedResultProblem } from "./recovery.ts";
import { accept, block, complete, feedEnd, recordSettled } from "./settlement.ts";
import { type AttemptRun, type Budget, releasedMs } from "./task-records.ts";
import type { Binding, Subject } from "./task-type.ts";
import {
  type Consideration,
  errorText,
  issues,
  pause,
  REASON_MAX,
  type WorkerContext,
} from "./worker-context.ts";

const stopOf = (signal: AbortSignal) =>
  signal.reason instanceof AttemptStopped
    ? signal.reason
    : new AttemptStopped("stopping", errorText(signal.reason));

export async function execute<Request, S extends Subject, Output, Result>(
  worker: WorkerContext<Request, S, Output, Result>,
  claim: ClaimedTask,
  request: Request,
): Promise<Consideration> {
  const {
    board,
    channel,
    type,
    records,
    deadlineMs,
    maxAttempts,
    retryDelayMs,
    releasedBackoffMs,
    unreadable,
    log,
    modelReady,
    halt,
    leaseSeconds,
  } = worker;
  const runAttempt = worker.run;
  const { kind, names } = type;
  const taskId = claim.task.id;
  const actor = claim.task.task?.claim?.actor ?? "";
  const subject = type.subject(taskId, request);
  const snapshot = type.snapshot(subject);
  log(`task ${taskId} claimed (epoch ${claim.epoch}, lease until ${claim.until})`);
  let history: Awaited<ReturnType<typeof records.readAttemptHistory>>;
  try {
    history = await records.readAttemptHistory(board, channel, taskId, actor);
  } catch (error) {
    unreadable.set(taskId, Date.now() + releasedBackoffMs);
    await claim.release().catch(() => {});
    throw error;
  }
  if (history.attempts.length === 0 && history.previousBudget) {
    log(
      `task ${taskId} new execution budget: the previous one ended with ${history.previousBudget.endedBy}`,
    );
  }
  const claimedAt = Date.now();
  const budgetStartedAt = history.startedAt ?? claimedAt;
  const deadlineAt =
    budgetStartedAt + deadlineMs + releasedMs(history.released, budgetStartedAt, claimedAt);
  const budget: Budget = {
    budgetStartedAt: new Date(budgetStartedAt).toISOString(),
    deadlineAt: new Date(deadlineAt).toISOString(),
    maxAttempts,
  };
  const attempts = history.attempts;
  const counted = () => attempts.filter((run) => run.outcome !== "model-unavailable").length;
  const kept = keepClaim(worker, claim, deadlineAt);
  const { signal } = kept.abort;
  worker.hold({ abort: kept.abort, claim });

  const lost = (attemptId: string): Consideration => {
    const reason = errorText(signal.reason);
    log(`task ${taskId} ${attemptId} stopped (${reason}); nothing accepted`);
    return { outcome: "claim-lost", attemptId, reason };
  };
  const asOwner = async <T>(write: () => Promise<T>): Promise<T | null> => {
    try {
      return await write();
    } catch (error) {
      if (!(error instanceof BoardError && error.code === "claim_lost")) throw error;
      kept.abort.abort(new AttemptStopped("claim-lost", `claim lost: ${error.message}`));
      return null;
    }
  };
  const release = async (reason: string): Promise<Consideration> => {
    if (counted() > 0) {
      try {
        if (await stillOwner(claim, asOwner, leaseSeconds)) {
          await board.reply(taskId, {
            text: records.releasedRecord(reason, new Date().toISOString()),
            noSync: true,
          });
        }
      } catch (error) {
        log(`task ${taskId} release not recorded: ${errorText(error)}`);
      }
    }
    await claim.release().catch(() => {});
    log(`task ${taskId} released, for any ${names.worker} to take: ${reason}`);
    return { outcome: "released", reason };
  };
  const exhaust = async (cause: string, reason: string): Promise<Consideration> => {
    const at = attempts.at(-1)?.attemptId ?? `${kind}-${taskId}`;
    if (!(await stillOwner(claim, asOwner, leaseSeconds))) return lost(at);
    const evidence = records.incompleteEvidence(
      subject,
      reason,
      cause,
      budget,
      attempts,
      await feedEnd(worker),
    );
    await board.reply(taskId, { text: evidence, noSync: true });
    if (!(await asOwner(() => claim.fail(reason.slice(0, REASON_MAX))))) return lost(at);
    await recordSettled(worker, taskId, records.settledRecord("failed", at, claim));
    log(`task ${taskId} failed: ${reason}`);
    return { outcome: "failed", reason };
  };
  const endAttempt = async (run: AttemptRun, next: string): Promise<boolean> => {
    if (!(await stillOwner(claim, asOwner, leaseSeconds))) return false;
    await board.reply(taskId, { text: records.attemptEnd(run, next), noSync: true });
    log(`task ${taskId} ${run.attemptId} ended: ${run.cause}`);
    return true;
  };
  const deadlinePassed = (run: AttemptRun, cause: string) => {
    run.outcome = "deadline";
    run.cause = cause;
    return endAttempt(run, "No retry left.");
  };

  try {
    for (const stored of [...history.results].reverse()) {
      const checked = await storedResultProblem(worker, stored, attempts, subject);
      if ("problem" in checked) {
        await board.reply(taskId, {
          text: records.rejectedResultRecord(stored, checked.problem),
          noSync: true,
        });
        log(
          `task ${taskId} stored ${names.result} ${stored.message} not accepted: ${checked.problem}`,
        );
        continue;
      }
      if (!(await stillOwner(claim, asOwner, leaseSeconds))) return lost(stored.attemptId);
      await board.reply(taskId, { text: records.reconciledRecord(stored, claim), noSync: true });
      const { message, attachment, sha256 } = stored;
      const done = await complete(
        worker,
        claim,
        checked.result,
        { message, attachment, sha256 },
        asOwner,
      );
      if (!done) return lost(stored.attemptId);
      log(
        `task ${taskId} reconciled: accepted ${names.result} ${stored.message} of ${stored.attemptId}`,
      );
      return { outcome: "completed", attemptId: stored.attemptId, reconciled: true };
    }

    const check = await modelReady(signal);
    if (check && "refused" in check) {
      const { refused } = check;
      const released = await release(`${refused.kind}: ${refused.message}`);
      halt(refused.kind, refused.message, fixThenResume(refused.fix));
      return released;
    }
    if (check) return release(`the model API cannot serve the model: ${check.unavailable}`);

    for (;;) {
      const previous = attempts.at(-1);
      if (signal.aborted && stopOf(signal).why !== "deadline") {
        return lost(previous?.attemptId ?? `${kind}-${taskId}`);
      }
      if (signal.aborted || Date.now() >= deadlineAt) {
        return exhaust(
          "deadline",
          `${kind} deadline of ${deadlineMs / 60_000} minutes passed after ${counted()} attempt(s); ${kind} INCOMPLETE`,
        );
      }
      if (counted() >= maxAttempts) {
        return exhaust(
          "retries",
          `${counted()} attempts did not finish (${maxAttempts - 1} transient retries allowed); last: ${previous?.cause ?? previous?.outcome}; ${kind} INCOMPLETE`,
        );
      }
      const run: AttemptRun = {
        attemptId: `${kind}-${taskId}-e${claim.epoch}-a${attempts.length + 1}`,
        attempt: counted() + 1,
        startedAt: new Date().toISOString(),
        outcome: "interrupted",
        cause: null,
        sessions: [],
        snapshot,
      };
      const binding = { ...subject, attemptId: run.attemptId } as Binding<S>;
      attempts.push(run);
      await board.reply(taskId, {
        text: records.attemptRecord(binding, run, budget, claim, history.previousBudget),
        noSync: true,
      });
      log(
        `task ${taskId} ${run.attemptId} started (attempt ${run.attempt} of up to ${maxAttempts})`,
      );

      let output: Output | null = null;
      let sessionWrites = Promise.resolve();
      const recordSession = (sessionId: string) => {
        if (run.sessions.includes(sessionId)) return;
        run.sessions.push(sessionId);
        sessionWrites = sessionWrites
          .then(() =>
            board.reply(taskId, {
              text: records.sessionRecord(run.attemptId, sessionId),
              noSync: true,
            }),
          )
          .then(
            () => {},
            (error: unknown) =>
              log(`task ${taskId} session ${sessionId} not recorded: ${errorText(error)}`),
          );
      };
      try {
        output = await runAttempt({
          request,
          taskId,
          attemptId: run.attemptId,
          signal,
          recordSession,
        });
      } catch (error) {
        if (!signal.aborted) {
          if (error instanceof AttemptError && error.kind === "needs-input") {
            run.outcome = "needs-input";
            run.cause = error.message.slice(0, 500);
            return block(worker, claim, binding, run, attempts, asOwner, lost);
          }
          const check = error instanceof ModelCallFailed ? await modelReady(signal) : null;
          const failure =
            error instanceof AttemptError
              ? error
              : check && "refused" in check
                ? check.refused
                : null;
          if (failure) {
            run.outcome = failure.kind;
            run.cause = failure.message.slice(0, 300);
            const settled = await exhaust(failure.kind, `${failure.kind}: ${run.cause}`);
            if (settled.outcome === "failed" && failure.kind !== "access-refused") {
              halt(failure.kind, run.cause, fixThenResume(failure.fix));
            }
            return settled;
          }
          if (check && "unavailable" in check) {
            run.outcome = "model-unavailable";
            run.cause = `the model API cannot serve the model: ${check.unavailable}`;
          } else {
            run.outcome = "transient";
            run.cause = `${kind} analysis could not finish: ${errorText(error)}`;
          }
        }
      }
      await sessionWrites;
      if (signal.aborted) {
        if (stopOf(signal).why !== "deadline") return lost(run.attemptId);
        if (!(await deadlinePassed(run, `${kind} deadline passed during the attempt`))) {
          return lost(run.attemptId);
        }
        continue;
      }

      if (run.outcome === "model-unavailable") {
        const next = `Released: any ${names.worker} may take the task. This attempt does not count against the retries.`;
        if (!(await endAttempt(run, next))) return lost(run.attemptId);
        return release(run.cause ?? "the model API cannot serve the model");
      }

      let result: Result | null = null;
      if (output) {
        try {
          result = type.bind(output, binding);
        } catch (error) {
          run.outcome = "transient";
          run.cause = `${kind} analysis produced an invalid ${names.result}: ${issues(error, names.result)}`;
        }
      }
      if (result === null) {
        const retrying = counted() < maxAttempts && Date.now() < deadlineAt;
        const next = retrying ? "Retrying in a fresh attempt." : "No retry left.";
        if (!(await endAttempt(run, next))) return lost(run.attemptId);
        if (retrying && retryDelayMs > 0) {
          await pause(retryDelayMs, signal);
        }
        continue;
      }

      const accepted = await accept(worker, claim, result, run.attemptId, signal, asOwner);
      if (!accepted) {
        if (stopOf(signal).why !== "deadline") return lost(run.attemptId);
        if (
          !(await deadlinePassed(
            run,
            `${kind} deadline passed while accepting the ${names.result}`,
          ))
        ) {
          return lost(run.attemptId);
        }
        continue;
      }
      run.outcome = "completed";
      return { outcome: "completed", attemptId: run.attemptId };
    }
  } finally {
    kept.stop();
    worker.hold(null);
  }
}
