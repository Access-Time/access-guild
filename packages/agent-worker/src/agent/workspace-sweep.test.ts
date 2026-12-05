import { afterEach, describe, expect, it } from "vitest";
import { startWorkspaceSweeps, type WorkspaceSweeps } from "./workspace-sweep.ts";

let sweeps: WorkspaceSweeps | undefined;

afterEach(async () => {
  await sweeps?.stop();
  sweeps = undefined;
});

const until = async (condition: () => boolean) => {
  const deadline = Date.now() + 2_000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("condition not met");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

describe("workspace sweeps", () => {
  it("sweeps once at start and again at each interval, logging what was swept", async () => {
    const lines: string[] = [];
    let runs = 0;
    sweeps = startWorkspaceSweeps(async () => `run ${++runs}`, {
      intervalMs: 20,
      log: (line) => lines.push(line),
    });

    await until(() => lines.length >= 3);
    expect(lines.slice(0, 3)).toEqual([
      "workspace sweep: run 1",
      "workspace sweep: run 2",
      "workspace sweep: run 3",
    ]);
  });

  it("logs a failed sweep and keeps sweeping", async () => {
    const lines: string[] = [];
    let runs = 0;
    sweeps = startWorkspaceSweeps(
      async () => {
        runs++;
        if (runs === 1) throw new Error("cache is locked");
        return "ok";
      },
      { intervalMs: 20, log: (line) => lines.push(line) },
    );

    await until(() => lines.includes("workspace sweep: ok"));
    expect(lines[0]).toBe("workspace sweep failed: cache is locked");
  });

  it("aborts a running sweep on stop and sweeps no more", async () => {
    const lines: string[] = [];
    let aborted = false;
    let runs = 0;
    sweeps = startWorkspaceSweeps(
      (signal) => {
        runs++;
        return new Promise((_, reject) => {
          signal.addEventListener("abort", () => {
            aborted = true;
            reject(new Error("aborted"));
          });
        });
      },
      { intervalMs: 10, log: (line) => lines.push(line) },
    );

    await sweeps.stop();
    await new Promise((resolve) => setTimeout(resolve, 40));

    expect(aborted).toBe(true);
    expect(runs).toBe(1);
    expect(lines).toEqual([]);
  });
});
