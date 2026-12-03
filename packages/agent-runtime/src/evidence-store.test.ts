import { appendFileSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { EvidencePersistenceError, EvidenceStore, retentionDays } from "./evidence-store.ts";

let root: string;
let clock: Date;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "reviewer-evidence-"));
  clock = new Date("2026-11-01T10:00:00.000Z");
});

const store = () => new EvidenceStore({ root, now: () => clock });

describe("diagnostic evidence store", () => {
  it("lists recorded lifecycle events as a traceable session reference", () => {
    const evidence = store();
    evidence.record({ type: "session.started", sessionId: "wrun_A", data: { attempt: "att-1" } });
    evidence.record({ type: "turn.started", sessionId: "wrun_A", turnId: "turn_0" });
    evidence.record({
      type: "model.started",
      sessionId: "wrun_A",
      turnId: "turn_0",
      data: { modelId: "model-endpoint/gpt-6.1-sol" },
    });
    evidence.record({
      type: "call.requested",
      sessionId: "wrun_A",
      turnId: "turn_0",
      data: { callId: "c1", toolName: "read_diff", input: { path: "a.ts" } },
    });
    evidence.record({
      type: "call.settled",
      sessionId: "wrun_A",
      turnId: "turn_0",
      data: { callId: "c1", outcome: "completed", output: "diff" },
    });
    clock = new Date("2026-11-01T10:00:05.000Z");
    evidence.record({
      type: "turn.settled",
      sessionId: "wrun_A",
      turnId: "turn_0",
      data: { outcome: "completed" },
    });

    expect(store().sessions()).toEqual([
      {
        sessionId: "wrun_A",
        attempt: "att-1",
        startedAt: "2026-11-01T10:00:00.000Z",
        lastActivityAt: "2026-11-01T10:00:05.000Z",
        turns: 1,
        openTurns: 0,
        outcome: "completed",
        models: ["model-endpoint/gpt-6.1-sol"],
        calls: 1,
        failures: [],
      },
    ]);
    expect(
      store()
        .find("att-1")
        .map((s) => s.sessionId),
    ).toEqual(["wrun_A"]);
    expect(store().find("wrun_A")[0]?.attempt).toBe("att-1");
    expect(
      store()
        .events("wrun_A")
        .map((event) => event.type),
    ).toEqual([
      "session.started",
      "turn.started",
      "model.started",
      "call.requested",
      "call.settled",
      "turn.settled",
    ]);
  });

  it("keeps evidence until the retention period has passed, then removes it", () => {
    const evidence = store();
    const settledSession = (sessionId: string) => {
      evidence.record({ type: "turn.started", sessionId, turnId: "turn_0" });
      evidence.record({
        type: "turn.settled",
        sessionId,
        turnId: "turn_0",
        data: { outcome: "completed" },
      });
    };
    clock = new Date("2026-10-01T00:00:00.000Z");
    settledSession("wrun_old");
    clock = new Date("2026-10-20T00:00:00.000Z");
    settledSession("wrun_recent");

    const beforeExpiry = evidence.prune({
      now: new Date("2026-10-30T23:59:59.000Z"),
      retentionDays: 30,
    });
    expect(beforeExpiry.removed).toEqual([]);
    expect(
      store()
        .sessions()
        .map((s) => s.sessionId),
    ).toEqual(["wrun_old", "wrun_recent"]);

    const afterExpiry = evidence.prune({
      now: new Date("2026-10-31T00:00:01.000Z"),
      retentionDays: 30,
    });
    expect(afterExpiry.removed).toEqual(["wrun_old"]);
    expect(
      store()
        .sessions()
        .map((s) => s.sessionId),
    ).toEqual(["wrun_recent"]);
    expect(store().events("wrun_old")).toEqual([]);
  });

  it("never removes an active session's evidence or files it does not own", () => {
    const evidence = store();
    clock = new Date("2026-10-01T00:00:00.000Z");
    evidence.record({ type: "turn.started", sessionId: "wrun_active", turnId: "turn_0" });
    clock = new Date("2026-10-25T00:00:00.000Z");
    evidence.record({ type: "model.started", sessionId: "wrun_active", turnId: "turn_0" });
    writeFileSync(join(root, "operator-notes.txt"), "keep");
    writeFileSync(join(root, "sessions", "README"), "keep");

    const result = evidence.prune({ now: new Date("2026-11-01T00:00:00.000Z"), retentionDays: 30 });

    expect(result.removed).toEqual([]);
    expect(store().find("wrun_active")[0]?.openTurns).toBe(1);
    expect(readFileSync(join(root, "operator-notes.txt"), "utf8")).toBe("keep");
    expect(readFileSync(join(root, "sessions", "README"), "utf8")).toBe("keep");
  });

  it("treats an unsettled session without activity for the retention period as abandoned", () => {
    const evidence = store();
    // A turn interrupted by a crash never records turn.settled.
    clock = new Date("2026-09-01T00:00:00.000Z");
    evidence.record({ type: "turn.started", sessionId: "wrun_crashed", turnId: "turn_0" });
    clock = new Date("2026-10-15T00:00:00.000Z");
    evidence.record({ type: "turn.started", sessionId: "wrun_running", turnId: "turn_0" });

    const result = evidence.prune({ now: new Date("2026-11-01T00:00:00.000Z"), retentionDays: 30 });

    expect(result).toEqual({ removed: ["wrun_crashed"], abandoned: ["wrun_crashed"], kept: 1 });
    expect(
      store()
        .sessions()
        .map((s) => s.sessionId),
    ).toEqual(["wrun_running"]);
  });

  it("finds every session linked to a review attempt", () => {
    const evidence = store();
    evidence.record({ type: "session.started", sessionId: "wrun_1", data: { attempt: "att-9" } });
    clock = new Date("2026-11-01T11:00:00.000Z");
    evidence.record({ type: "session.started", sessionId: "wrun_2", data: { attempt: "att-9" } });
    evidence.record({
      type: "session.started",
      sessionId: "wrun_3",
      data: { attempt: "att-other" },
    });

    expect(
      store()
        .find("att-9")
        .map((s) => s.sessionId),
    ).toEqual(["wrun_1", "wrun_2"]);
    expect(store().find("missing")).toEqual([]);
  });

  it("removes one session's evidence on request and leaves the others", () => {
    store().record({ type: "turn.started", sessionId: "wrun_keep", turnId: "turn_0" });
    store().record({ type: "turn.started", sessionId: "wrun_drop", turnId: "turn_0" });

    expect(store().remove("wrun_drop")).toBe(true);
    expect(store().remove("wrun_drop")).toBe(false);
    expect(
      store()
        .sessions()
        .map((s) => s.sessionId),
    ).toEqual(["wrun_keep"]);
  });

  it("keeps listing and pruning when a write was cut off mid-line", () => {
    store().record({ type: "turn.started", sessionId: "wrun_cut", turnId: "turn_0" });
    appendFileSync(join(root, "sessions", "wrun_cut.ndjson"), '{"at":"2026-11-01T10:');

    expect(store().find("wrun_cut")[0]).toMatchObject({ turns: 1, openTurns: 1 });
    expect(store().prune({ now: clock, retentionDays: 30 }).kept).toBe(1);
  });

  it("redacts runtime secret values before evidence reaches storage", () => {
    const secret = "sk-model-endpoint-key-0123456789";
    const evidence = new EvidenceStore({
      root,
      now: () => clock,
      secrets: () => ({ "model endpoint key": secret }),
    });

    evidence.record({
      type: "call.settled",
      sessionId: "wrun_S",
      data: { output: { header: `Bearer ${secret}`, nested: [secret] } },
    });

    expect(store().events("wrun_S")[0]?.data).toEqual({
      output: {
        header: "Bearer [redacted: model endpoint key]",
        nested: ["[redacted: model endpoint key]"],
      },
    });
  });

  it("bounds oversized event data instead of storing it whole", () => {
    store().record({
      type: "call.settled",
      sessionId: "wrun_L",
      data: { outcome: "completed", output: "x".repeat(200_000) },
    });

    const [event] = store().events("wrun_L");
    expect(event?.type).toBe("call.settled");
    expect(event?.data).toMatchObject({ truncated: true, bytes: expect.any(Number) });
    expect(JSON.stringify(event).length).toBeLessThan(70_000);
  });

  it("reports an unwritable store as a persistence failure without echoing the event", () => {
    const blocked = join(root, "not-a-directory");
    writeFileSync(blocked, "");
    const evidence = new EvidenceStore({ root: blocked, now: () => clock });

    let failure: unknown;
    try {
      evidence.record({ type: "call.settled", sessionId: "wrun_P", data: { output: "payload" } });
    } catch (error) {
      failure = error;
    }

    expect(failure).toBeInstanceOf(EvidencePersistenceError);
    expect((failure as EvidencePersistenceError).category).toBe("persistence");
    expect(String((failure as Error).message)).toMatch(
      /evidence could not be written \(ENOTDIR\)/i,
    );
    expect(String((failure as Error).message)).not.toContain("payload");
  });
});

describe("local diagnostic retention setting", () => {
  it("defaults to 30 days", () => {
    expect(retentionDays(undefined)).toBe(30);
    expect(retentionDays("")).toBe(30);
  });

  it("accepts a configured whole number of days", () => {
    expect(retentionDays("7")).toBe(7);
    expect(retentionDays("365")).toBe(365);
  });

  it("rejects unusable values as a configuration error", () => {
    for (const value of ["0", "01", "-3", "1.5", "thirty", "30d"]) {
      expect(() => retentionDays(value)).toThrow(
        /DIAGNOSTIC_RETENTION_DAYS .*whole number of days/,
      );
    }
  });
});
