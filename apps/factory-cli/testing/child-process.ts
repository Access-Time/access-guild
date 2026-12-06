import { spawn } from "node:child_process";

export interface ChildResult {
  status: number;
  stdout: string;
  stderr: string;
}

export interface ChildOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  input?: string;
  onLine?: (line: string) => void;
}

export function runChild(
  command: string,
  args: readonly string[],
  options: ChildOptions = {},
): Promise<ChildResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const collect = (append: (text: string) => void) => (chunk: Buffer) => {
      const text = chunk.toString();
      append(text);
      if (options.onLine) for (const line of text.split("\n")) if (line) options.onLine(line);
    };
    child.stdout.on(
      "data",
      collect((text) => {
        stdout += text;
      }),
    );
    child.stderr.on(
      "data",
      collect((text) => {
        stderr += text;
      }),
    );
    child.on("error", reject);
    child.on("close", (status) => resolve({ status: status ?? 1, stdout, stderr }));
    child.stdin.end(options.input ?? "");
  });
}

export async function runChecked(
  command: string,
  args: readonly string[],
  options: ChildOptions & { redact?: readonly string[] } = {},
): Promise<string> {
  const result = await runChild(command, args, options);
  if (result.status !== 0) {
    const said = (options.redact ?? []).reduce(
      (text, secret) => text.replaceAll(secret, "[redacted]"),
      `${result.stdout}\n${result.stderr}`.trim(),
    );
    throw new Error(`${command} ${args.slice(0, 3).join(" ")} exited ${result.status}:\n${said}`);
  }
  return result.stdout;
}
