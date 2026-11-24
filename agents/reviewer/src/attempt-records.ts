import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

/** Review attempt ids: short opaque ids from the Board worker, safe as one file-name segment. */
export const ATTEMPT_ID = /^[A-Za-z0-9._:-]{1,128}$/;

export const isAttemptId = (value: unknown): value is string =>
  typeof value === "string" && ATTEMPT_ID.test(value);

/**
 * One JSON record per review attempt in the workspace volume's `attempts` directory, named
 * `<attempt id><suffix>`: written atomically and readable by the reviewer only, for valid attempt
 * ids only. A missing, unreadable or invalid record loads as null.
 */
export function attemptRecords<T>(root: string, suffix: string) {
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
        return JSON.parse(await readFile(file(attemptId), "utf8")) as T;
      } catch {
        return null;
      }
    },
  };
}
