import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { readSecret, type SecretInput } from "./terminal.ts";

const KEY = `agm_${"k".repeat(43)}`;

function terminal(isTTY: boolean) {
  const input = new PassThrough() as PassThrough & SecretInput;
  const raw: boolean[] = [];
  input.isTTY = isTTY;
  input.setRawMode = (mode: boolean) => {
    raw.push(mode);
    return input;
  };
  const output = new PassThrough();
  let shown = "";
  output.on("data", (chunk: Buffer) => {
    shown += chunk.toString();
  });
  return { input, output, raw, shown: () => shown };
}

describe("reading a secret", () => {
  it("reads a typed key in raw mode and shows none of it", async () => {
    const { input, output, raw, shown } = terminal(true);

    const read = readSecret("Reviewer machine key:", { input, output });
    input.write(KEY.slice(0, 10));
    input.write(`x\u007f${KEY.slice(10)}\r`);

    await expect(read).resolves.toBe(KEY);
    expect(raw).toEqual([true, false]);
    expect(shown()).toContain("Reviewer machine key:");
    expect(shown()).not.toContain(KEY.slice(4, 12));
  });

  it("stops at Ctrl-C with no key", async () => {
    const { input, output, raw } = terminal(true);

    const read = readSecret("Key:", { input, output });
    input.write(`${KEY.slice(0, 8)}\u0003`);

    await expect(read).rejects.toThrow(/Canceled/);
    expect(raw).toEqual([true, false]);
  });

  it("reads a piped key from standard input and shows nothing", async () => {
    const { input, output, shown } = terminal(false);

    const read = readSecret("Key:", { input, output });
    input.end(`${KEY}\n`);

    await expect(read).resolves.toBe(KEY);
    expect(shown()).toBe("");
  });
});
