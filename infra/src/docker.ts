import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Image Compose builds for the reviewer service. */
export const REVIEWER_IMAGE = "access-guild/reviewer:local";

export interface DockerContext {
  /** Repository root holding compose.yaml and the generated .env. */
  root: string;
}

function run(cwd: string, command: string, args: string[], input?: string): string {
  const result = spawnSync(command, args, {
    cwd,
    encoding: "utf8",
    input,
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["pipe", "pipe", "pipe"],
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(
      `${command} ${args.join(" ")} failed (exit ${result.status}): ${result.stderr.trim()}`,
    );
  }
  return result.stdout;
}

/** Runs `docker compose` with captured output. */
export function compose(ctx: DockerContext, args: string[], input?: string): string {
  return run(ctx.root, "docker", ["compose", "-f", join(ctx.root, "compose.yaml"), ...args], input);
}

/** Runs `docker compose` attached to the operator's terminal (interactive login, builds). */
export function composeInteractive(ctx: DockerContext, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn("docker", ["compose", "-f", join(ctx.root, "compose.yaml"), ...args], {
      cwd: ctx.root,
      stdio: "inherit",
    });
    child.on("error", reject);
    child.on("exit", (code) =>
      code === 0 ? resolve() : reject(new Error(`docker compose ${args[0]} exited ${code}`)),
    );
  });
}

export function docker(ctx: DockerContext, args: string[]): string {
  return run(ctx.root, "docker", args);
}

export function volumeExists(name: string): boolean {
  return spawnSync("docker", ["volume", "inspect", name], { stdio: "ignore" }).status === 0;
}

/**
 * Runs a Node ES module inside the running reviewer container. Secrets stay in the
 * container's mounted files; the script must print only non-secret JSON.
 */
export function execInReviewer<T>(ctx: DockerContext, script: string): T {
  const output = compose(
    ctx,
    ["exec", "-T", "reviewer", "node", "--input-type=module", "-"],
    script,
  );
  return JSON.parse(output) as T;
}

/** Image label holding the model the reviewer image was built with. */
const MODEL_LABEL = "io.access-guild.reviewer.model";

/**
 * The model the running reviewer container was built with, read from its image label, or
 * undefined when no reviewer container is running. Eve compiles the model into the image,
 * so this, not `.env`, is what the reviewer actually requests.
 */
export function runningReviewerModel(ctx: DockerContext): string | undefined {
  const id = compose(ctx, ["ps", "-q", "--status", "running", "reviewer"]).trim();
  if (!id) return undefined;
  const labels = JSON.parse(
    docker(ctx, ["inspect", id, "--format", "{{json .Config.Labels}}"]),
  ) as Record<string, string> | null;
  return labels?.[MODEL_LABEL] ?? "unknown (image predates model label; run `pnpm factory up`)";
}

/** Streams `docker export` of a fresh container from the image (filesystem only, no volumes). */
export function exportImageFilesystem(image: string): {
  stream: NodeJS.ReadableStream;
  done: Promise<void>;
} {
  const id = spawnSync("docker", ["create", image], { encoding: "utf8" }).stdout.trim();
  if (!id) throw new Error(`Could not create a container from ${image}.`);
  const child = spawn("docker", ["export", id], { stdio: ["ignore", "pipe", "inherit"] });
  const done = new Promise<void>((resolve, reject) => {
    child.on("error", reject);
    child.on("exit", (code) => {
      spawnSync("docker", ["rm", id], { stdio: "ignore" });
      code === 0 ? resolve() : reject(new Error(`docker export exited ${code}`));
    });
  });
  return { stream: child.stdout, done };
}

/**
 * Lists the files a Dockerfile's build context admits, by building a throwaway probe
 * that reuses that Dockerfile's `<name>.dockerignore` against the same context.
 */
export function buildContextFiles(
  ctx: DockerContext,
  dockerfile: string,
  baseImage: string,
): string[] {
  const dir = mkdtempSync(join(tmpdir(), "factory-context-"));
  try {
    copyFileSync(
      join(ctx.root, `${dockerfile}.dockerignore`),
      join(dir, "probe.Dockerfile.dockerignore"),
    );
    writeFileSync(
      join(dir, "probe.Dockerfile"),
      `FROM ${baseImage}\nCOPY . /context\nRUN find /context -type f | sed 's|^/context/|CONTEXT_FILE |'\n`,
    );
    // cacheonly output: nothing is tagged or left behind besides build cache.
    const probe = spawnSync(
      "docker",
      [
        "buildx",
        "build",
        "--progress=plain",
        "--no-cache",
        "--output=type=cacheonly",
        "-f",
        join(dir, "probe.Dockerfile"),
        ".",
      ],
      { cwd: ctx.root, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
    );
    if (probe.status !== 0) throw new Error(`Build context probe failed: ${probe.stderr.trim()}`);
    return [...probe.stderr.matchAll(/^#\d+ [\d.]+ CONTEXT_FILE (\S+)$/gm)]
      .map((match) => match[1] ?? "")
      .sort();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
