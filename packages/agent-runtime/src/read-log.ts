import { appendFile, mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { isAttemptId } from "./attempt-records.ts";

export interface InspectionRecord {
  path: string;
  scope: "diff" | "head" | "base" | "requirement";
  from: number;
  to: number;
  total: number;
}

export interface Reader {
  agent: string;
  sessionId: string | null;
}

export type ReadEntry = InspectionRecord & Reader;

const readEntry = z.object({
  agent: z.string(),
  sessionId: z.string().nullable(),
  path: z.string(),
  scope: z.enum(["diff", "head", "base", "requirement"]),
  from: z.number(),
  to: z.number(),
  total: z.number(),
});

export function readLog(root: string) {
  const file = (attemptId: string) => join(root, "attempts", `${attemptId}.reads.jsonl`);
  return {
    async append(attemptId: string, entry: ReadEntry): Promise<void> {
      if (!isAttemptId(attemptId)) return;
      await mkdir(join(root, "attempts"), { recursive: true });
      await appendFile(file(attemptId), `${JSON.stringify(entry)}\n`, { mode: 0o600 });
    },
    async load(attemptId: string): Promise<ReadEntry[]> {
      if (!isAttemptId(attemptId)) return [];
      try {
        const text = await readFile(file(attemptId), "utf8");
        return text
          .split("\n")
          .filter((line) => line.trim())
          .map((line) => readEntry.parse(JSON.parse(line)));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
        throw error;
      }
    },
  };
}

export type ReadCoverage = "complete" | "partial" | "none";

function covers(ranges: [number, number][], start: number, total: number): boolean {
  let reached = start;
  for (const [from, to] of [...ranges].sort((a, b) => a[0] - b[0])) {
    if (from > reached) return false;
    reached = Math.max(reached, to);
    if (reached >= total) return true;
  }
  return reached >= total;
}

export function readCoverage(
  reads: ReadEntry[],
  path: string,
  scope: ReadEntry["scope"],
): ReadCoverage {
  const own = reads.filter((read) => read.path === path && read.scope === scope);
  if (own.length === 0) return "none";
  const total = own[0]?.total ?? 0;
  const complete =
    scope === "diff" || scope === "requirement"
      ? covers(
          own.map((read) => [read.from, read.to]),
          0,
          total,
        )
      : total === 0 ||
        covers(
          own.map((read) => [read.from, read.to + 1]),
          1,
          total + 1,
        );
  return complete ? "complete" : "partial";
}
