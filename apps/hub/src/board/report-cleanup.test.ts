import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { internal } from "../../convex/_generated/api.js";
import type { Id } from "../../convex/_generated/dataModel.js";
import { MINUTE } from "../../testing/board.ts";
import { type HubTest, hubTest } from "../../testing/hub.ts";
import { storeFile } from "../../testing/reports.ts";
import { seedTask } from "../../testing/tasks.ts";

const NOW = Date.UTC(2026, 11, 6, 12);
const DAY = 24 * 60 * MINUTE;

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
});

afterEach(() => {
  vi.useRealTimers();
});

async function storedFile(t: HubTest) {
  const { storageId } = await storeFile(t, new TextEncoder().encode("{}"));
  return storageId;
}

function fileExists(t: HubTest, storageId: Id<"_storage">) {
  return t.run(async (ctx) => (await ctx.db.system.get(storageId)) !== null);
}

async function cleanUp(t: HubTest) {
  await t.mutation(internal.board.deleteUnusedReports, {});
  await t.finishAllScheduledFunctions(vi.runAllTimers);
}

describe("report clean-up", () => {
  it("deletes a file older than one day that no task points to", async () => {
    const t = hubTest();
    const unused = await storedFile(t);
    vi.advanceTimersByTime(DAY + MINUTE);

    await cleanUp(t);

    expect(await fileExists(t, unused)).toBe(false);
  });

  it("keeps an old file that a task's result points to", async () => {
    const t = hubTest();
    const report = await storedFile(t);
    await seedTask(t, {
      kind: "review",
      state: "completed",
      result: { report, sha256: "0".repeat(64), attempt: "review-x-e1-a1", epoch: 1 },
    });
    vi.advanceTimersByTime(DAY + MINUTE);

    await cleanUp(t);

    expect(await fileExists(t, report)).toBe(true);
  });

  it("keeps an unused file younger than one day", async () => {
    const t = hubTest();
    const fresh = await storedFile(t);
    vi.advanceTimersByTime(DAY - MINUTE);

    await cleanUp(t);

    expect(await fileExists(t, fresh)).toBe(true);
  });

  it("reaches an unused file behind a full page of kept files", async () => {
    const t = hubTest();
    for (let n = 0; n < 101; n++) {
      const report = await storedFile(t);
      await seedTask(t, {
        kind: "review",
        state: "completed",
        result: { report, sha256: "0".repeat(64), attempt: `review-x-e1-a${n}`, epoch: 1 },
      });
    }
    const unused = await storedFile(t);
    vi.advanceTimersByTime(DAY + MINUTE);

    await cleanUp(t);

    expect(await fileExists(t, unused)).toBe(false);
  });
});
