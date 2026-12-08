import { spawn, spawnSync } from "node:child_process";

const OUTPUT_LIMIT = 64 * 1024 * 1024;

export class DockerCommandFailed extends Error {
  readonly exitCode: number | null;
  readonly stderr: string;

  constructor(args: readonly string[], exitCode: number | null, stderr: string) {
    super(`docker ${args.join(" ")} failed (exit ${exitCode}): ${stderr.trim()}`);
    this.exitCode = exitCode;
    this.stderr = stderr;
  }
}

export interface DockerProcess {
  run(args: readonly string[], input?: string): string;
  tryRun(
    args: readonly string[],
    input?: string,
  ): {
    ok: boolean;
    stdout: string;
    stderr: string;
    missing: boolean;
  };
  runShowingOutput(args: readonly string[]): Promise<void>;
}

export function dockerProcess(cwd: string): DockerProcess {
  const spawnDocker = (args: readonly string[], input?: string) =>
    spawnSync("docker", args, {
      cwd,
      encoding: "utf8",
      input,
      maxBuffer: OUTPUT_LIMIT,
      stdio: ["pipe", "pipe", "pipe"],
    });

  return {
    run(args, input) {
      const result = spawnDocker(args, input);
      if (result.error) throw result.error;
      if (result.status !== 0) throw new DockerCommandFailed(args, result.status, result.stderr);
      return result.stdout;
    },
    tryRun(args, input) {
      const result = spawnDocker(args, input);
      return {
        ok: !result.error && result.status === 0,
        stdout: result.stdout ?? "",
        stderr: result.stderr ?? "",
        missing: (result.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT",
      };
    },
    runShowingOutput(args) {
      return new Promise((resolve, reject) => {
        const child = spawn("docker", args, { cwd, stdio: "inherit" });
        child.on("error", reject);
        child.on("exit", (code) =>
          code === 0 ? resolve() : reject(new DockerCommandFailed(args, code, "")),
        );
      });
    },
  };
}
