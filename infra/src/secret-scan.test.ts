import { describe, expect, it } from "vitest";
import { scanForSecrets } from "./secret-scan.ts";

async function* chunks(...parts: string[]) {
  for (const part of parts) yield Buffer.from(part);
}

describe("secret scan", () => {
  const secrets = {
    "proxy client key": "s3cr3t-proxy-key-value",
    "operator key": "op-key-0987654321",
  };

  it("reports which secrets occur, by label only", async () => {
    const found = await scanForSecrets(chunks("header op-key-0987654321 trailer"), secrets);
    expect(found).toEqual(["operator key"]);
  });

  it("finds a secret split across chunk boundaries", async () => {
    const found = await scanForSecrets(chunks("....s3cr3t-pro", "xy-key-", "value...."), secrets);
    expect(found).toEqual(["proxy client key"]);
  });

  it("reports nothing for clean content", async () => {
    expect(await scanForSecrets(chunks("nothing to see", " here"), secrets)).toEqual([]);
  });

  it("refuses to scan for empty secrets, which would match everything", async () => {
    await expect(scanForSecrets(chunks("x"), { empty: "" })).rejects.toThrow(/empty/);
  });
});
