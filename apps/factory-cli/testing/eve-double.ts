import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { z } from "zod";
import type { AgentScript } from "./fake-docker.ts";

const seenRequests = z.object({
  sessions: z.number(),
  authorizations: z.array(z.string().nullable()),
});

export type EveSession = { status: number } | { records: unknown[]; keepOpen?: boolean };

export interface EveDoubleOptions {
  health?: string;
  session?: EveSession;
}

export interface EveDouble {
  inAgent: AgentScript;
  seen(): Promise<{ sessions: number; authorizations: (string | null)[] }>;
  close(): Promise<void>;
}

export const EVE_KEY = "eve-operator-key";

const SERVER = join(import.meta.dirname, "eve-double-server.ts");

export async function startEveDouble(options: EveDoubleOptions = {}): Promise<EveDouble> {
  const keyDir = mkdtempSync(join(tmpdir(), "eve-double-"));
  const keyFile = join(keyDir, "eve-key");
  writeFileSync(keyFile, `${EVE_KEY}\n`);
  const server = spawn(process.execPath, [SERVER, JSON.stringify(options)], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  const [line] = (await once(createInterface({ input: server.stdout }), "line")) as [string];
  const port = line.trim();
  return {
    inAgent: nodeInAgent({ PORT: port, EVE_KEY_FILE: keyFile }),
    async seen() {
      const response = await fetch(`http://127.0.0.1:${port}/double/seen`);
      return seenRequests.parse(await response.json());
    },
    async close() {
      server.kill();
      await once(server, "exit");
      rmSync(keyDir, { recursive: true, force: true });
    },
  };
}

export function nodeInAgent(env: Record<string, string>): AgentScript {
  return (_service, input) => {
    const result = spawnSync(process.execPath, ["--input-type=module", "-"], {
      input,
      encoding: "utf8",
      env: { PATH: process.env.PATH ?? "", ...env },
      timeout: 10_000,
    });
    if (result.status !== 0) throw new Error(result.stderr || `node exited ${result.status}`);
    return result.stdout;
  };
}
