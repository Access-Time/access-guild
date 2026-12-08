import type { StorageWriter } from "convex/server";
import type { DatabaseWriter } from "../../convex/_generated/server.js";

export const REPORT_RETENTION_MS = 24 * 60 * 60 * 1000;

const PAGE_SIZE = 100;

export async function deleteUnusedReports(
  db: DatabaseWriter,
  storage: StorageWriter,
  { now, cursor }: { now: number; cursor: string | null },
): Promise<string | null> {
  const files = await db.system
    .query("_storage")
    .withIndex("by_creation_time", (q) => q.lt("_creationTime", now - REPORT_RETENTION_MS))
    .paginate({ cursor, numItems: PAGE_SIZE });
  for (const file of files.page) {
    const user = await db
      .query("tasks")
      .withIndex("by_report", (q) => q.eq("result.report", file._id))
      .first();
    if (user === null) await storage.delete(file._id);
  }
  return files.isDone ? null : files.continueCursor;
}
