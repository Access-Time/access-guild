import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { writableDirProblem } from "./writable-dir.ts";

const uid = process.getuid?.() ?? -1;

describe("writableDirProblem", () => {
  it("accepts a directory this uid owns and can write", () => {
    const dir = mkdtempSync(join(tmpdir(), "writable-"));
    mkdirSync(join(dir, "acme.git"));
    writeFileSync(join(dir, "acme.git", "HEAD"), "");

    expect(writableDirProblem(dir, uid)).toBeNull();
  });

  it("names a directory it cannot write, with the fix", () => {
    const dir = mkdtempSync(join(tmpdir(), "readonly-"));
    chmodSync(dir, 0o500);

    expect(writableDirProblem(dir, uid)).toMatch(/cannot write .*EACCES.*bootstrap/);
    chmodSync(dir, 0o700);
  });

  it("names the first path another uid owns", () => {
    const dir = mkdtempSync(join(tmpdir(), "foreign-"));
    mkdirSync(join(dir, "acme.git"));

    expect(writableDirProblem(dir, uid + 1)).toMatch(
      new RegExp(`${dir} is not owned by this agent's uid ${uid + 1}`),
    );
  });
});
