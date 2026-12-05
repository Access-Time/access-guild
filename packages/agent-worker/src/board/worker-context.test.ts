import { describe, expect, it } from "vitest";
import { pause } from "./worker-context.ts";

describe("pause", () => {
  it("ends at once when its signal was already aborted", async () => {
    const started = performance.now();
    await pause(60_000, AbortSignal.abort());
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  it("ends early when its signal aborts during the wait", async () => {
    const abort = new AbortController();
    const started = performance.now();
    const waiting = pause(60_000, abort.signal);
    abort.abort();
    await waiting;
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  it("waits the full time without an abort", async () => {
    const started = performance.now();
    await pause(30, new AbortController().signal);
    expect(performance.now() - started).toBeGreaterThanOrEqual(25);
  });
});
