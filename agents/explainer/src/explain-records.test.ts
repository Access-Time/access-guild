import { readFileSync } from "node:fs";
import { agentTaskType } from "@access-guild/agent-worker";
import { type AttemptRun, taskRecords } from "@access-guild/agent-worker/task-records";
import { afterEach, describe, expect, it, vi } from "vitest";
import { explainer } from "./explainer.ts";

const golden = JSON.parse(
  readFileSync(new URL("../testing/explain-records.golden.json", import.meta.url), "utf8"),
) as Record<string, unknown>;

const explainTaskType = agentTaskType(explainer);

const head = "a".repeat(40);
const subject = {
  taskId: "msg_task",
  requestId: `github:1:pr:7:head:${head}:explain`,
  repository: { id: 1, fullName: "acme/web" },
  pullRequest: { number: 7, headSha: head, baseSha: "b".repeat(40) },
};
const binding = { ...subject, attemptId: "explain-msg_task-e2-a1" };
const run: AttemptRun = {
  attemptId: binding.attemptId,
  attempt: 1,
  startedAt: "2026-11-23T10:00:00.000Z",
  outcome: "transient",
  cause: "explain analysis could not finish: boom",
  sessions: ["ses_1"],
  snapshot: explainTaskType.snapshot(subject),
};
const budget = {
  budgetStartedAt: "2026-11-23T10:00:00.000Z",
  deadlineAt: "2026-11-23T10:10:00.000Z",
  maxAttempts: 3,
};
const claim = { epoch: 2, until: "2026-11-23T10:05:00.000Z" };
const stored = {
  attemptId: binding.attemptId,
  message: "msg_walkthrough",
  attachment: "att_walkthrough",
  sha256: "f".repeat(64),
  storedAt: "2026-11-23T10:03:00.000Z",
  claimEpoch: 2,
  leaseUntil: "2026-11-23T10:05:00.000Z",
  confirmed: true,
};
const report = explainTaskType.bind(
  {
    walkthrough: {
      changed: "refund() now takes dollars instead of cents.",
      works: "`src/payments.ts` multiplies the dollar amount by 100.",
    },
    externalEvidence: [],
    sessions: ["ses_1"],
  },
  binding,
);

afterEach(() => {
  vi.useRealTimers();
});

describe("the explainer's Board records", () => {
  it("are the explain records the bridge and recovery already read, byte for byte", () => {
    vi.useFakeTimers({ now: new Date("2026-11-23T10:04:00.000Z") });
    const records = taskRecords(explainTaskType);
    const question = "Which PR should the walkthrough cover?";
    expect({
      kind: explainTaskType.kind,
      names: explainTaskType.names,
      attempt: records.attemptRecord(binding, run, budget, claim, { endedBy: records.settledKind }),
      session: records.sessionRecord(binding.attemptId, "ses_1"),
      stored: records.storedResultRecord(binding.attemptId, "f".repeat(64), claim),
      confirmed: records.confirmedResultRecord(binding.attemptId, "msg_walkthrough", claim),
      reconciled: records.reconciledRecord(stored, claim),
      rejected: records.rejectedResultRecord(stored, "its attempt explained another PR snapshot"),
      released: records.releasedRecord(
        "the model API cannot serve the model: 503",
        "2026-11-23T10:04:00.000Z",
      ),
      ended: records.attemptEnd(run, "Retrying in a fresh attempt."),
      incomplete: records.incompleteEvidence(
        subject,
        "3 attempts did not finish; explain INCOMPLETE",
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
      summary: explainTaskType.summary(report),
      outcome: explainTaskType.outcome(report),
      completion: explainTaskType.completion(report, {
        message: stored.message,
        attachment: stored.attachment,
        sha256: stored.sha256,
      }),
    }).toEqual(golden);
  });
});
