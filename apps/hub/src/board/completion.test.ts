import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../../convex/_generated/api.js";
import { claimAs, type HeldTask, heldTask, storedTask, taskEvents } from "../../testing/board.ts";
import { type HubTest, hubTest, machineKeyFor, refusalOf } from "../../testing/hub.ts";
import {
  failingReviewReport,
  type StoredReport,
  storeFile,
  storeReport,
  walkthroughReport,
} from "../../testing/reports.ts";

const NOW = Date.UTC(2026, 11, 6, 12);

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
});

afterEach(() => {
  vi.useRealTimers();
});

type Started = HeldTask & { attemptId: string };

async function startedTask(t: HubTest, kind: "review" | "explain"): Promise<Started> {
  const held = await heldTask(t, { kind });
  const { attemptId } = await t.mutation(api.board.startAttempt, {
    machineKey: held.machineKey,
    taskId: held.taskId,
    epoch: held.epoch,
  });
  return { ...held, attemptId };
}

async function boundTo(t: HubTest, started: Started) {
  const { request } = await storedTask(t, started.taskId);
  return { taskId: started.taskId, attemptId: started.attemptId, request };
}

const FAIL_SUMMARY = {
  kind: "review" as const,
  verdict: "FAIL" as const,
  confidence: 2,
  findings: [
    { severity: "blocking", count: 1 },
    { severity: "note", count: 2 },
  ],
};

const { kind: _kind, ...FAIL_SUMMARY_REVIEW } = FAIL_SUMMARY;

type Summary = typeof FAIL_SUMMARY | { kind: "explain" };

function complete(
  t: HubTest,
  started: Started,
  stored: StoredReport,
  summary: Summary = FAIL_SUMMARY,
  overrides: { attemptId?: string } = {},
) {
  return t.action(api.board.complete, {
    machineKey: started.machineKey,
    taskId: started.taskId,
    epoch: started.epoch,
    attemptId: overrides.attemptId ?? started.attemptId,
    storageId: stored.storageId,
    sha256: stored.sha256,
    summary,
  });
}

function eventTypes(events: { type: string }[]) {
  return events.map(({ type }) => type);
}

describe("upload URL", () => {
  it("gives the holder a short-lived upload URL", async () => {
    const t = hubTest();
    const held = await heldTask(t, { kind: "review" });

    const url = await t.mutation(api.board.uploadUrl, {
      machineKey: held.machineKey,
      taskId: held.taskId,
      epoch: held.epoch,
    });

    expect(url).toMatch(/^https:\/\//);
  });

  it("refuses a machine key that does not hold the task", async () => {
    const t = hubTest();
    const held = await heldTask(t, { kind: "review" });
    const other = await machineKeyFor(t, "desktop", "reviewer");

    const refusal = await refusalOf(
      t.mutation(api.board.uploadUrl, {
        machineKey: other.key,
        taskId: held.taskId,
        epoch: held.epoch,
      }),
    );

    expect(refusal).toEqual({
      code: "claim-lost",
      reason: "this machine key does not hold the task",
    });
  });

  it("refuses an old epoch", async () => {
    const t = hubTest();
    const held = await heldTask(t, { kind: "review" });
    await t.mutation(api.board.release, {
      machineKey: held.machineKey,
      taskId: held.taskId,
      epoch: held.epoch,
      reason: "pause --now",
      cause: "paused",
    });
    await claimAs(t, held);

    const refusal = await refusalOf(
      t.mutation(api.board.uploadUrl, {
        machineKey: held.machineKey,
        taskId: held.taskId,
        epoch: held.epoch,
      }),
    );

    expect(refusal.code).toBe("claim-lost");
  });
});

describe("complete", () => {
  it("completes a review task with its typed review summary and sets publication pending", async () => {
    const t = hubTest();
    const started = await startedTask(t, "review");
    const stored = await storeReport(t, failingReviewReport(await boundTo(t, started)));

    await complete(t, started, stored);

    const task = await storedTask(t, started.taskId);
    expect(task.state).toBe("completed");
    expect(task.claim).toBeUndefined();
    expect(task.result).toEqual({
      report: stored.storageId,
      sha256: stored.sha256,
      attempt: started.attemptId,
      epoch: started.epoch,
      review: {
        verdict: "FAIL",
        confidence: 2,
        findings: [
          { severity: "blocking", count: 1 },
          { severity: "note", count: 2 },
        ],
      },
    });
    expect(task.publication).toEqual({ status: "pending", deliveryAttempts: 0 });
    const events = await taskEvents(t, started.taskId);
    expect(eventTypes(events).slice(-3)).toEqual([
      "attempt-ended",
      "completed",
      "publication-pending",
    ]);
    expect(events.at(-3)).toMatchObject({
      agent: started.agent,
      epoch: started.epoch,
      data: { attemptId: started.attemptId, outcome: "completed", sessions: ["ses_review_1"] },
    });
  });

  it("completes a review task from a v1 review report while reviewers update", async () => {
    const t = hubTest();
    const started = await startedTask(t, "review");
    const stored = await storeReport(t, {
      ...failingReviewReport(await boundTo(t, started)),
      schema: "access-guild.review-report/v1",
    });

    await complete(t, started, stored);

    expect((await storedTask(t, started.taskId)).state).toBe("completed");
  });

  it("completes a review task whose report follows up on a previous review", async () => {
    const t = hubTest();
    const started = await startedTask(t, "review");
    const report = failingReviewReport(await boundTo(t, started));
    const stored = await storeReport(t, {
      ...report,
      findings: report.findings.map((finding, index) =>
        index === 0 ? { ...finding, earlier: "E1" } : finding,
      ),
      resolved: [{ earlier: "E2", reason: "Zero amounts are now rejected." }],
    });

    await complete(t, started, stored);

    expect((await storedTask(t, started.taskId)).result?.review).toEqual(FAIL_SUMMARY_REVIEW);
  });

  it("refuses a v1 review report that gives follow-ups", async () => {
    const t = hubTest();
    const started = await startedTask(t, "review");
    const stored = await storeReport(t, {
      ...failingReviewReport(await boundTo(t, started)),
      schema: "access-guild.review-report/v1",
      resolved: [{ earlier: "E1", reason: "Fixed." }],
    });

    const refusal = await refusalOf(complete(t, started, stored));

    expect(refusal.code).toBe("report-refused");
  });

  it("schedules the first delivery attempt of the publication and its delivery guard", async () => {
    const t = hubTest();
    const started = await startedTask(t, "review");
    const stored = await storeReport(t, failingReviewReport(await boundTo(t, started)));

    await complete(t, started, stored);

    const scheduled = await t.run((ctx) => ctx.db.system.query("_scheduled_functions").collect());
    const deliveries = scheduled.filter(({ name }) =>
      ["publisher:deliver", "publications:guardDelivery"].includes(name),
    );
    const args = [{ taskId: started.taskId, deliveryAttempt: 1 }];
    expect(deliveries.map(({ name, args }) => ({ name, args }))).toEqual([
      { name: "publisher:deliver", args },
      { name: "publications:guardDelivery", args },
    ]);
    const [deliver, guard] = deliveries;
    expect((guard?.scheduledTime ?? 0) - (deliver?.scheduledTime ?? 0)).toBe(2 * 60_000);
  });

  it("completes an explain task with no review summary", async () => {
    const t = hubTest();
    const started = await startedTask(t, "explain");
    const stored = await storeReport(t, walkthroughReport(await boundTo(t, started)));

    await complete(t, started, stored, { kind: "explain" });

    const task = await storedTask(t, started.taskId);
    expect(task.state).toBe("completed");
    expect(task.result).toEqual({
      report: stored.storageId,
      sha256: stored.sha256,
      attempt: started.attemptId,
      epoch: started.epoch,
    });
    expect(task.publication).toEqual({ status: "pending", deliveryAttempts: 0 });
  });

  it("answers success to a repeated complete for the same claim and file", async () => {
    const t = hubTest();
    const started = await startedTask(t, "review");
    const stored = await storeReport(t, failingReviewReport(await boundTo(t, started)));
    await complete(t, started, stored);
    const before = await taskEvents(t, started.taskId);

    await expect(complete(t, started, stored)).resolves.toBeNull();

    expect(await taskEvents(t, started.taskId)).toEqual(before);
  });

  it("refuses a repeated complete from another machine key", async () => {
    const t = hubTest();
    const started = await startedTask(t, "review");
    const stored = await storeReport(t, failingReviewReport(await boundTo(t, started)));
    await complete(t, started, stored);
    const other = await machineKeyFor(t, "desktop", "reviewer");

    const refusal = await refusalOf(complete(t, { ...started, machineKey: other.key }, stored));

    expect(refusal.code).toBe("claim-lost");
  });

  it("refuses a sha256 that does not match the stored file", async () => {
    const t = hubTest();
    const started = await startedTask(t, "review");
    const stored = await storeReport(t, failingReviewReport(await boundTo(t, started)));

    const refusal = await refusalOf(complete(t, started, { ...stored, sha256: "0".repeat(64) }));

    expect(refusal).toEqual({
      code: "report-refused",
      reason: "the sha256 does not match the stored file",
    });
    expect((await storedTask(t, started.taskId)).state).toBe("claimed");
  });

  it("refuses a file over 10 MiB", async () => {
    const t = hubTest();
    const started = await startedTask(t, "review");
    const stored = await storeFile(t, new Uint8Array(10 * 1024 * 1024 + 1).fill(0x20));

    const refusal = await refusalOf(complete(t, started, stored));

    expect(refusal.code).toBe("report-refused");
    expect(refusal.reason).toContain("10485761 bytes");
  });

  it("refuses a report of the other task kind", async () => {
    const t = hubTest();
    const started = await startedTask(t, "review");
    const stored = await storeReport(t, walkthroughReport(await boundTo(t, started)));

    const refusal = await refusalOf(complete(t, started, stored));

    expect(refusal.code).toBe("report-refused");
    expect(refusal.reason).toContain("review report contract");
  });

  it("refuses a file that is not JSON", async () => {
    const t = hubTest();
    const started = await startedTask(t, "review");
    const stored = await storeFile(t, new TextEncoder().encode("not json"));

    const refusal = await refusalOf(complete(t, started, stored));

    expect(refusal).toEqual({ code: "report-refused", reason: "the report is not JSON" });
  });

  it("refuses a report bound to another PR head", async () => {
    const t = hubTest();
    const started = await startedTask(t, "review");
    const report = failingReviewReport(await boundTo(t, started));
    report.binding.pullRequest.headSha = "c".repeat(40);
    const stored = await storeReport(t, report);

    const refusal = await refusalOf(complete(t, started, stored));

    expect(refusal).toEqual({
      code: "report-refused",
      reason: "the report is bound to another task, attempt or PR snapshot",
    });
  });

  it("refuses a report bound to another attempt", async () => {
    const t = hubTest();
    const started = await startedTask(t, "review");
    const bound = await boundTo(t, started);
    const stored = await storeReport(t, failingReviewReport({ ...bound, attemptId: "review-x" }));

    const refusal = await refusalOf(complete(t, started, stored));

    expect(refusal.code).toBe("report-refused");
  });

  it("refuses an attempt id that is not the open attempt", async () => {
    const t = hubTest();
    const started = await startedTask(t, "review");
    const bound = { ...(await boundTo(t, started)), attemptId: "review-x" };
    const stored = await storeReport(t, failingReviewReport(bound));

    const refusal = await refusalOf(complete(t, started, stored, FAIL_SUMMARY, bound));

    expect(refusal).toEqual({
      code: "report-refused",
      reason: "attempt review-x is not the open attempt",
    });
  });

  it("refuses a summary that does not match the report", async () => {
    const t = hubTest();
    const started = await startedTask(t, "review");
    const stored = await storeReport(t, failingReviewReport(await boundTo(t, started)));

    const refusal = await refusalOf(
      complete(t, started, stored, { ...FAIL_SUMMARY, confidence: 5 }),
    );

    expect(refusal).toEqual({
      code: "report-refused",
      reason: "the summary does not match the report",
    });
  });

  it("refuses completion after the lease ran out", async () => {
    const t = hubTest();
    const started = await startedTask(t, "review");
    const stored = await storeReport(t, failingReviewReport(await boundTo(t, started)));
    vi.advanceTimersByTime(started.until - Date.now() + 1);
    await t.finishInProgressScheduledFunctions();

    const refusal = await refusalOf(complete(t, started, stored));

    expect(refusal.code).toBe("claim-lost");
    expect((await storedTask(t, started.taskId)).state).toBe("ready");
  });
});
