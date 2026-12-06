import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { AGENTS } from "./agents.ts";

const ROOT = resolve(import.meta.dirname, "../../../..");

function dockerignoreRules(dockerfile: string): string[] {
  return readFileSync(resolve(ROOT, `${dockerfile}.dockerignore`), "utf8")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"));
}

describe.each(AGENTS.map((agent) => [agent.role, agent] as const))(
  "the %s image's build context",
  (_role, agent) => {
    const rules = dockerignoreRules(agent.dockerfile);
    const sourceDirs = [
      `agents/${agent.role}/src`,
      ...agent.workspacePackages
        .filter(({ sources }) => sources === "src")
        .map(({ dir, sources }) => `${dir}/${sources}`),
    ];

    it("excludes everything first, so state, env and other files never enter it", () => {
      expect(rules[0]).toBe("**");
    });

    it("lets in only the workspace manifests, the agent's sources and the packages it uses", () => {
      expect(rules.filter((rule) => rule.startsWith("!")).sort()).toEqual(
        [
          "!package.json",
          "!pnpm-lock.yaml",
          "!pnpm-workspace.yaml",
          `!agents/${agent.role}/package.json`,
          `!agents/${agent.role}/agent/**`,
          `!agents/${agent.role}/src/**`,
          ...agent.workspacePackages.flatMap(({ dir, sources }) => [
            `!${dir}/package.json`,
            `!${dir}/${sources}/**`,
          ]),
        ].sort(),
      );
    });

    it("keeps the tests out of every source folder it lets in", () => {
      for (const dir of sourceDirs) {
        expect(rules, dir).toContain(`${dir}/**/*.test.ts`);
      }
    });
  },
);
