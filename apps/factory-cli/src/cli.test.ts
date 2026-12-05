import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const CLI = resolve(import.meta.dirname, "cli.ts");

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
    [["pair"], /Usage: pnpm factory pair.*create.*rotate/s],
    [["pair", "create", "--agents", "reviewer", ...url], /required option '--name <machine>'/],
    [["pair", "create", "--name", "Big Box", "--agents", "reviewer", ...url], /not a machine name/],
    [["pair", "create", "--name", "box", ...url], /required option '--agents <roles>'/],
    [
      ["pair", "create", "--name", "box", "--agents", "reviewer,writer", ...url],
      /Unknown agent role "writer"/,
    ],
    [["agents", "revoke", ...url], /missing required argument 'machine'/],
    [["agents", "list", ...url], /too many arguments for 'agents'/],
  ])("refuses %j as a usage error before it reads any secret", (args, message) => {
    const { status, output } = factory(...args);

    expect(status).toBe(2);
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
  it("gives options after a subcommand to that subcommand", () => {
    const { status, output } = factory(
      "agents",
      "revoke",
      "box",
      "--admin-secret-file",
      "/nonexistent/admin-secret",
      ...url,
    );

    expect(status).toBe(1);
    expect(output).toContain("No admin secret file at /nonexistent/admin-secret");
  });
});

describe("usage", () => {
  it("shows the commands and exits 2 without a command", () => {
    const { status, output } = factory();

    expect(status).toBe(2);
    expect(output).toMatch(/Usage: pnpm factory.*setup.*verify/s);
  });

  it.each([["--help"], ["pair", "create", "--help"], ["help", "verify"]])(
    "shows help for %j and exits 0",
    (...args) => {
      const { status, output } = factory(...args);

      expect(status).toBe(0);
      expect(output).toContain("Usage: pnpm factory");
    },
  );

  it.each([
    [["up", "--pr", "3"], /unknown option '--pr'/],
    [["nope"], /unknown command 'nope'/],
    [["verify", "--review"], /unknown option '--review'/],
    [["pause", "--wait", "0"], /--wait <seconds>.*positive whole number/s],
  ])("refuses %j as a usage error", (args, message) => {
    const { status, output } = factory(...args);

    expect(status).toBe(2);
    expect(output).toMatch(message);
  });
});
