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
      expect(output).toMatch(/no longer takes a Board credential.*Board gateway.*paired machine/s);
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

describe("pair and agents", () => {
  const url = ["--url", "https://bridge.example.test"];

  it.each([
    [["pair"], /pair takes create or rotate/],
    [["pair", "create", "--agents", "reviewer", ...url], /needs a machine name/],
    [["pair", "create", "--name", "Big Box", "--agents", "reviewer", ...url], /not a machine name/],
    [["pair", "create", "--name", "box", ...url], /needs --agents/],
    [
      ["pair", "create", "--name", "box", "--agents", "reviewer,writer", ...url],
      /Unknown agent role "writer"/,
    ],
    [["agents", "revoke", ...url], /needs a machine name/],
    [["agents", "list", ...url], /agents takes no argument or revoke/],
  ])("refuses %j before it reads any secret", (args, message) => {
    const { status, output } = factory(...args);

    expect(status).not.toBe(0);
    expect(output).toMatch(message);
  });

  it("refuses an admin secret file that is not there, naming the file", () => {
    const { status, output } = factory(
      "pair",
      "create",
      "--name",
      "box",
      "--agents",
      "reviewer",
      "--admin-secret-file",
      "/nonexistent/admin-secret",
      ...url,
    );

    expect(status).toBe(1);
    expect(output).toContain("No admin secret file at /nonexistent/admin-secret");
  });
});
