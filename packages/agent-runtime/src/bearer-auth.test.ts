import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { authenticateOperator } from "./bearer-auth.ts";

const KEY = "operator-key-0123456789abcdefghijklmnop";

function keyFile(contents: string): string {
  const path = join(mkdtempSync(join(tmpdir(), "reviewer-auth-")), "eve-key");
  writeFileSync(path, contents);
  chmodSync(path, 0o400);
  return path;
}

function request(authorization?: string): Request {
  const headers = new Headers();
  if (authorization !== undefined) headers.set("authorization", authorization);
  return new Request("http://reviewer.test/eve/v1/session", { method: "POST", headers });
}

describe("operator authentication for Eve sessions", () => {
  const file = keyFile(`${KEY}\n`);

  it("admits the configured operator bearer key", () => {
    expect(authenticateOperator(request(`Bearer ${KEY}`), file, "reviewer")).toMatchObject({
      principalId: "local-operator",
      principalType: "service",
    });
  });

  it.each([
    ["missing header", undefined],
    ["empty bearer", "Bearer "],
    ["non-bearer scheme", `Basic ${KEY}`],
    ["truncated key", `Bearer ${KEY.slice(0, -1)}`],
    ["wrong key of same length", `Bearer ${"x".repeat(KEY.length)}`],
    ["key with trailing data", `Bearer ${KEY} extra`],
  ])("rejects %s", (_label, header) => {
    expect(authenticateOperator(request(header), file, "reviewer")).toBeNull();
  });

  it("fails closed with a configuration error when the configured key is empty", () => {
    for (const header of ["Bearer ", `Bearer ${KEY}`]) {
      expect(() => authenticateOperator(request(header), keyFile("\n"), "reviewer")).toThrow(
        /reviewer operator key is empty; run credential bootstrap/i,
      );
    }
  });

  it("fails loudly when the key file is missing instead of admitting requests", () => {
    expect(() =>
      authenticateOperator(request(`Bearer ${KEY}`), "/nonexistent/eve-key", "reviewer"),
    ).toThrow(/reviewer operator key is unreadable \(ENOENT\)/i);
  });
});
