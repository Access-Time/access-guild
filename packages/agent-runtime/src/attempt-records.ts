import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { z } from "zod";

export const ATTEMPT_ID = /^[A-Za-z0-9._:-]{1,128}$/;

export const isAttemptId = (value: unknown): value is string =>
  typeof value === "string" && ATTEMPT_ID.test(value);

export function attemptRecords<T>(root: string, suffix: string, schema: z.ZodType<T>) {
  const dir = join(root, "attempts");
  const file = (attemptId: string) => join(dir, `${attemptId}${suffix}`);
  return {
    async save(attemptId: string, value: T): Promise<void> {
      if (!isAttemptId(attemptId)) throw new Error("invalid attempt id");
      await mkdir(dir, { recursive: true });
      const temporary = `${file(attemptId)}.${process.pid}.tmp`;
      await writeFile(temporary, JSON.stringify(value), { mode: 0o600 });
      await rename(temporary, file(attemptId));
    },
    async load(attemptId: string | null | undefined): Promise<T | null> {
      if (!isAttemptId(attemptId)) return null;
      try {
        return schema.parse(JSON.parse(await readFile(file(attemptId), "utf8")));
      } catch {
        return null;
      }
    },
  };
}
