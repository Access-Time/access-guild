import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { EventCursorStore } from "./review-worker.ts";

/**
 * The processed event-feed cursor in a small file on the reviewer's own volume, so a restarted
 * process replays notifications it missed. It names the feed it belongs to: a cursor of another
 * board or channel is never replayed. A missing or unreadable file means following from now;
 * ready-task discovery still finds every durable task. Not a queue and not task state.
 */
export function fileEventCursor(file: string, feed: string): EventCursorStore {
  return {
    async load() {
      try {
        const saved = JSON.parse(await readFile(file, "utf8")) as {
          feed?: unknown;
          cursor?: unknown;
        };
        return saved.feed === feed && typeof saved.cursor === "string" ? saved.cursor : null;
      } catch {
        return null;
      }
    },
    async save(cursor) {
      await mkdir(dirname(file), { recursive: true });
      // Replaced whole, so a crash mid-write never leaves a half-written cursor behind.
      const next = `${file}.next`;
      await writeFile(next, `${JSON.stringify({ feed, cursor })}\n`);
      await rename(next, file);
    },
  };
}
