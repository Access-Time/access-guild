import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentRole } from "@access-guild/contracts/agent-roles";
import type { TaskRequest } from "@access-guild/contracts/task-request";
import type { WalkthroughReport } from "@access-guild/contracts/walkthrough-report";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type BoardFake, startBoardFake } from "../../testing/board-fake.ts";
import {
  type ExplainOutput,
  type ExplainSubject,
  explained,
  explainTaskType,
} from "../../testing/explain-task.ts";
import { until } from "../../testing/worker-harness.ts";
import { readMachineKey } from "../board/board-access.ts";
import { type BoardRuntime, type BoardRuntimeOptions, startBoardRuntime } from "./board-runtime.ts";

const EXPLAINER: BoardRuntimeOptions<
  TaskRequest,
  ExplainSubject,
  ExplainOutput,
  WalkthroughReport
> = {
  role: "explainer",
  deadline: { setting: "EXPLAIN_DEADLINE_MINUTES", defaultMinutes: 10 },
  type: explainTaskType(),
  analysis: () => explained,
};

let fake: BoardFake;
let eve: Server;
let dir: string;
let runtime: BoardRuntime | null = null;
let lines: string[];

beforeEach(async () => {
  fake = startBoardFake();
  dir = mkdtempSync(join(tmpdir(), "machine-key-"));
  eve = createServer((_req, res) => res.end(JSON.stringify({ status: "ready" })));
  await new Promise<void>((resolve) => eve.listen(0, "127.0.0.1", resolve));
  lines = [];
  vi.spyOn(console, "log").mockImplementation((line: string) => {
    lines.push(String(line));
  });
});

afterEach(async () => {
  await runtime?.stop();
  runtime = null;
  vi.restoreAllMocks();
  eve.closeAllConnections();
  await new Promise((resolve) => eve.close(resolve));
  fake.close();
  rmSync(dir, { recursive: true, force: true });
});

function keyFile(machineKey: string): string {
  const file = join(dir, "machine-key");
  writeFileSync(file, `${machineKey}\n`, { mode: 0o400 });
  return file;
}

function start(machineKey: string, onHalt?: (reason: string) => void) {
  const env = {
    PORT: String((eve.address() as AddressInfo).port),
    HUB_URL: "https://hub.example.convex.cloud",
    MACHINE_KEY_FILE: keyFile(machineKey),
  };
  runtime = startBoardRuntime(
    env,
    {
      ...EXPLAINER,
      connect: (settings, role: AgentRole) =>
        fake.client(readMachineKey(settings.machineKeyFile, role)),
    },
    onHalt,
  );
  return runtime;
}

const logged = (pattern: RegExp) =>
  until(
    () => lines,
    (seen) => seen.some((line) => pattern.test(line)),
  );

describe("an agent's Board runtime on the hub", () => {
  it("checks who it is with whoami, then works tasks of its kind, never logging its machine key", async () => {
    const machineKey = fake.machineKey("laptop", "explainer");
    await start(machineKey)?.ready;
    const id = fake.admit("explain");

    await until(
      () => fake.task(id).state,
      (state) => state === "completed",
    );
    const text = lines.join("\n");
    expect(text).toContain("hub identity: machine laptop, role explainer; working explain tasks");
    expect(text).not.toContain(machineKey);
    expect(text).not.toContain(machineKey.slice(4));
  });

  it("halts with the reason, claiming nothing, when the hub refuses its machine key", async () => {
    const machineKey = fake.machineKey("laptop", "explainer");
    fake.revoke(machineKey);
    const id = fake.admit("explain");
    const halts: string[] = [];
    start(machineKey, (reason) => halts.push(reason));

    await logged(/halted:/);
    expect(halts).toEqual([
      "config failure: the hub refused this machine's explainer machine key (key-refused: machine key revoked). Store a new machine key with `pnpm factory machine-key explainer`, then run `pnpm factory resume`.",
    ]);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(fake.task(id).epoch).toBe(0);
    expect(lines.join("\n")).not.toContain(machineKey);
  });

  it("halts when its machine key is another role's key", async () => {
    const halts: string[] = [];
    start(fake.machineKey("laptop", "reviewer"), (reason) => halts.push(reason));

    await logged(/halted:/);
    expect(halts[0]).toMatch(
      /^config failure: the machine key in .* is the reviewer key of machine laptop, not a key for the explainer role\. Store a new machine key with `pnpm factory machine-key explainer`/,
    );
  });

  it("is off when no hub is configured", () => {
    expect(startBoardRuntime({}, EXPLAINER)).toBeNull();
    expect(lines.join("\n")).toMatch(/off: no hub configured/);
  });

  it("refuses to start without a usable machine key file, naming the file and the fix", () => {
    expect(() =>
      startBoardRuntime(
        {
          HUB_URL: "https://hub.example.convex.cloud",
          MACHINE_KEY_FILE: join(dir, "absent"),
        },
        EXPLAINER,
      ),
    ).toThrow(
      /explainer machine key file .*absent is unreadable.*pnpm factory machine-key explainer/,
    );
  });
});
