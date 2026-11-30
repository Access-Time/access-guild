import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const CLI = resolve(import.meta.dirname, "cli.ts");

/** Runs `pnpm factory …` as the operator does. These cases stop before any settings are read. */
function factory(...args: string[]) {
  const run = spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8" });
  return { status: run.status, output: `${run.stdout}${run.stderr}` };
}

describe("board-setup", () => {
  it.each([["--token-file", "/tmp/token"], ["--vercel-login"]])(
    "refuses %s: the reviewer holds no Board credential",
    (...option) => {
      const { status, output } = factory(
        "board-setup",
        "--producer",
        "vercel:project:prj_bridge:production",
        ...option,
      );

      expect(status).toBe(1);
      expect(output).toMatch(
        /no longer takes a Board credential.*Board gateway.*reviewer access key/s,
      );
    },
  );

  it("refuses the Board team and board name the gateway fixes", () => {
    const { status, output } = factory(
      "board-setup",
      "--producer",
      "vercel:project:prj_bridge:production",
      "--team",
      "access-time",
    );

    expect(status).toBe(1);
    expect(output).toMatch(/--team.*gateway/s);
  });
});
