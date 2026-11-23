import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { fileEventCursor } from "./event-cursor.ts";

const dir = () => mkdtempSync(join(tmpdir(), "event-cursor-"));

describe("the reviewer's saved event cursor", () => {
  it("survives a new process for the same feed", async () => {
    const file = join(dir(), "board", "event-cursor.json");
    await fileEventCursor(file, "team/board#review").save("815");

    expect(await fileEventCursor(file, "team/board#review").load()).toBe("815");
  });

  it("is ignored for another feed, so a changed board or channel starts from now", async () => {
    const file = join(dir(), "event-cursor.json");
    await fileEventCursor(file, "team/board#review").save("815");

    expect(await fileEventCursor(file, "team/board#review-acceptance").load()).toBeNull();
  });

  it("starts from now when nothing was saved, the cursor was forgotten or the file is unreadable", async () => {
    const root = dir();
    expect(await fileEventCursor(join(root, "missing.json"), "f").load()).toBeNull();

    const forgotten = join(root, "forgotten.json");
    await fileEventCursor(forgotten, "f").save("815");
    await fileEventCursor(forgotten, "f").save(null);
    expect(await fileEventCursor(forgotten, "f").load()).toBeNull();

    const corrupt = join(root, "corrupt.json");
    writeFileSync(corrupt, "{not json");
    expect(await fileEventCursor(corrupt, "f").load()).toBeNull();
  });
});
