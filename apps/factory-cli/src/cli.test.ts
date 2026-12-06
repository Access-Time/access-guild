import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const CLI = resolve(import.meta.dirname, "cli.ts");

function factory(...args: string[]) {
  const run = spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8" });
  return { status: run.status, output: `${run.stdout}${run.stderr}` };
}

describe("removed commands", () => {
  it.each([["board-setup"], ["pair"], ["agents"], ["revoke"]])(
    "no longer has %s: the hub's dashboard replaces it",
    (command) => {
      const { status, output } = factory(command);

      expect(status).toBe(2);
      expect(output).toMatch(new RegExp(`unknown command '${command}'`));
    },
  );
});

describe("hub commands", () => {
  it.each([
    [["machine-key"], /missing required argument 'role'/],
    [["machine-key", "writer"], /Unknown agent role "writer"/],
    [["hub-env", "--app-id", "1"], /required option '--private-key-file <path>'/],
    [["hub-deploy", "--deploy-key"], /unknown option '--deploy-key'/],
  ])("refuses %j as a usage error before it reads any secret", (args, message) => {
    const { status, output } = factory(...args);

    expect(status).toBe(2);
    expect(output).toMatch(message);
  });

  it("refuses a deploy key file that is not there, naming it and running no child", () => {
    const { status, output } = factory(
      "hub-deploy",
      "--deploy-key-file",
      "/nonexistent/convex-deploy-key",
    );

    expect(status).toBe(1);
    expect(output).toContain("No Convex deploy key file at /nonexistent/convex-deploy-key");
  });
});

describe("usage", () => {
  it("shows the commands and exits 2 without a command", () => {
    const { status, output } = factory();

    expect(status).toBe(2);
    expect(output).toMatch(/Usage: pnpm factory.*setup.*verify/s);
  });

  it.each([["--help"], ["hub-env", "--help"], ["help", "verify"]])(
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
