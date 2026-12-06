import { join } from "node:path";
import type { DockerProcess } from "./process.ts";

export interface UpOptions {
  services?: readonly string[];
  recreate?: boolean;
}

export interface ExecResult {
  ok: boolean;
  stdout: string;
  stderr: string;
}

export interface ComposeProject {
  up(options?: UpOptions): Promise<void>;
  down(): Promise<void>;
  containerId(service: string, options?: { running?: boolean }): string | undefined;
  exec(service: string, command: readonly string[], input?: string): string;
  tryExec(service: string, command: readonly string[]): ExecResult;
  statusTable(): string;
}

export function composeProject(process: DockerProcess, root: string): ComposeProject {
  const file = join(root, "compose.yaml");
  const compose = (args: readonly string[], input?: string) =>
    process.run(["compose", "-f", file, ...args], input);

  return {
    async up(options = {}) {
      const args = [
        "compose",
        "-f",
        file,
        "up",
        "-d",
        "--wait",
        "--build",
        "--remove-orphans",
        ...(options.recreate ? ["--force-recreate"] : []),
        ...(options.services ?? []),
      ];
      await process.runShowingOutput(args);
    },
    async down() {
      await process.runShowingOutput(["compose", "-f", file, "down"]);
    },
    containerId(service, options = {}) {
      const status = options.running ? ["--status", "running"] : [];
      return compose(["ps", "-q", ...status, service]).trim() || undefined;
    },
    exec: (service, command, input) => compose(["exec", "-T", service, ...command], input),
    tryExec(service, command) {
      const { ok, stdout, stderr } = process.tryRun([
        "compose",
        "-f",
        file,
        "exec",
        "-T",
        service,
        ...command,
      ]);
      return { ok, stdout, stderr };
    },
    statusTable: () => compose(["ps", "--all"]),
  };
}
