import { readFileSync } from "node:fs";
import { type AttemptRun, taskRecords } from "@access-guild/board-worker/task-records";
import { afterEach, describe, expect, it, vi } from "vitest";
import { reviewTaskType } from "./review-worker.ts";

/**
 * The review records as the reviewer wrote them before the Board task lifecycle moved into
 * `@access-guild/board-worker`. The bridge, acceptance and recovery of tasks already on Board read
 * these exact texts, so the reviewer's task type must keep producing them byte for byte.
 */
const golden = JSON.parse(
  readFileSync(new URL("./test-support/review-records.golden.json", import.meta.url), "utf8"),
) as Record<string, string>;

const head = "a".repeat(40);
const subject = {
  taskId: "msg_task",
  requestId: `github:1:pr:7:head:${head}:automatic`,
  repository: { id: 1, fullName: "acme/web" },
  pullRequest: { number: 7, headSha: head, baseSha: "b".repeat(40) },
};
const binding = { ...subject, attemptId: "review-msg_task-e2-a1" };
const run: AttemptRun = {
  attemptId: binding.attemptId,
  attempt: 1,
  startedAt: "2026-11-23T10:00:00.000Z",
  outcome: "transient",
  cause: "review analysis could not finish: boom",
  sessions: ["ses_1"],
  snapshot: reviewTaskType.snapshot(subject),
};
const budget = {
  budgetStartedAt: "2026-11-23T10:00:00.000Z",
  deadlineAt: "2026-11-23T10:20:00.000Z",
  maxAttempts: 3,
};
const claim = { epoch: 2, until: "2026-11-23T10:05:00.000Z" };
const stored = {
  attemptId: binding.attemptId,
  message: "msg_report",
  attachment: "att_report",
  sha256: "f".repeat(64),
  storedAt: "2026-11-23T10:03:00.000Z",
  claimEpoch: 2,
  leaseUntil: "2026-11-23T10:05:00.000Z",
  confirmed: true,
};

afterEach(() => {
  vi.useRealTimers();
});

describe("the reviewer's Board records", () => {
  it("are the review records the bridge and recovery already read, byte for byte", () => {
    vi.useFakeTimers({ now: new Date("2026-11-23T10:04:00.000Z") });
    const records = taskRecords(reviewTaskType);
    const question = "Which spec applies?";
    expect({
      attempt: records.attemptRecord(binding, run, budget, claim, { endedBy: records.settledKind }),
      session: records.sessionRecord(binding.attemptId, "ses_1"),
      resumed: records.resumeRecord(binding, run, claim),
      stored: records.storedResultRecord(binding.attemptId, "f".repeat(64), claim),
      confirmed: records.confirmedResultRecord(binding.attemptId, "msg_report", claim),
      reconciled: records.reconciledRecord(stored, claim),
      rejected: records.rejectedResultRecord(stored, "its attempt reviewed another PR snapshot"),
      released: records.releasedRecord(
        "the model endpoint cannot serve the model: 503",
        "2026-11-23T10:04:00.000Z",
      ),
      ended: records.attemptEnd(run, "Retrying in a fresh attempt."),
      incomplete: records.incompleteEvidence(
        subject,
        "3 attempts did not finish; review INCOMPLETE",
        "retries",
        budget,
        [run],
        "cursor_1",
      ),
      settled: records.settledRecord("failed", binding.attemptId, claim),
      blocked: records.blockedEvidence(
        binding,
        question,
        [{ ...run, outcome: "needs-input", cause: question }],
        "cursor_2",
      ),
    }).toEqual(golden);
  });
});
