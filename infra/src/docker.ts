import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Image Compose builds for the reviewer service. */
export const REVIEWER_IMAGE = "access-guild/reviewer:local";
/** The reviewer Dockerfile's pinned base image, for one-off helpers that need no reviewer build. */
export const REVIEWER_BASE_IMAGE =
  "node:24-bookworm-slim@sha256:dc26ae92c9fb15cf6b1d63e20f0944b2efe0f115b20e00be48fb23fceb061c54";
/** Resource limits and hardening for the factory's one-off helper containers. */
export const ONE_OFF_CONTAINER_FLAGS = [
  "--rm",
  "--network=none",
  "--read-only",
  "--cap-drop=ALL",
  "--security-opt=no-new-privileges:true",
  "--memory=512m",
  "--cpus=1",
  "--pids-limit=128",
];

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

/** The running reviewer container's id, or "" when it is not running. */
export function runningReviewerContainer(ctx: DockerContext): string {
  return compose(ctx, ["ps", "-q", "--status", "running", "reviewer"]).trim();
}

/**
 * One environment value of the running reviewer container, as Compose started it: undefined when
 * no reviewer container runs or it has no such value. Only for non-secret settings.
 */
export function runningReviewerSetting(ctx: DockerContext, name: string): string | undefined {
  const id = runningReviewerContainer(ctx);
  if (!id) return undefined;
  const env = JSON.parse(docker(ctx, ["inspect", id, "--format", "{{json .Config.Env}}"])) as
    | string[]
    | null;
  const entry = env?.find((line) => line.startsWith(`${name}=`));
  return entry === undefined ? undefined : entry.slice(name.length + 1);
}

/** Image label holding the model the reviewer image was built with. */
const MODEL_LABEL = "io.access-guild.reviewer.model";

/**
 * The model the running reviewer container was built with, read from its image label:
 * undefined when no reviewer container is running, null when its image predates the label.
 * Eve compiles the model into the image, so this, not `.env`, is what the reviewer requests.
 */
export function runningReviewerModel(ctx: DockerContext): string | null | undefined {
  const id = runningReviewerContainer(ctx);
  if (!id) return undefined;
  const labels = JSON.parse(
    docker(ctx, ["inspect", id, "--format", "{{json .Config.Labels}}"]),
  ) as Record<string, string> | null;
  return labels?.[MODEL_LABEL] ?? null;
}

/** A Compose-managed volume's real name, as Compose resolves it. */
export function composeVolumeName(ctx: DockerContext, volume: string): string {
  const config = JSON.parse(compose(ctx, ["config", "--format", "json"])) as {
    volumes?: Record<string, { name?: string }>;
  };
  const name = config.volumes?.[volume]?.name;
  if (!name) throw new Error(`compose.yaml declares no ${volume} volume.`);
  return name;
}

/** Volumes the reviewer writes to as its own uid: Eve history, evidence, repository caches. */
const REVIEWER_WRITABLE_VOLUMES = ["reviewer-data", "reviewer-evidence", "reviewer-repos"];

/**
 * Preflight: existing reviewer volumes must be owned by the uid the reviewer runs as.
 * Docker copies the image's ownership into a named volume only when it is first created,
 * so after a uid change (e.g. bootstrap re-run as another Linux user) old contents keep
 * the old owner and the reviewer cannot write its history or evidence. Read-only check:
 * it never changes ownership or contents; the error names the explicit operator fix.
 */
export function checkReviewerVolumeOwnership(ctx: DockerContext, uid: string, gid: string): void {
  const problems: string[] = [];
  for (const volume of REVIEWER_WRITABLE_VOLUMES) {
    const name = composeVolumeName(ctx, volume);
    if (!volumeExists(name)) continue;
    // Runs as the reviewer's ids: anything it does not own, or cannot even read, is reported.
    const result = spawnSync(
      "docker",
      [
        "run",
        ...ONE_OFF_CONTAINER_FLAGS,
        `--user=${uid}:${gid}`,
        "--entrypoint=find",
        `--volume=${name}:/volume:ro`,
        REVIEWER_BASE_IMAGE,
        "/volume",
        "!",
        "-uid",
        uid,
        "-print",
        "-quit",
      ],
      { encoding: "utf8" },
    );
    if (result.error) throw result.error;
    const denied = /^find: [‘'`]?([^’'`:]+)[’'`]?: Permission denied$/m.exec(result.stderr);
    const foreign = result.stdout.trim().split("\n")[0] || denied?.[1];
    if (!foreign && result.status !== 0) {
      throw new Error(`Could not check ownership of volume ${name}: ${result.stderr.trim()}`);
    }
    if (foreign) {
      problems.push(
        `volume ${name} holds ${foreign.replace(/^\/volume/, "") || "its root directory"} not owned by the reviewer's uid ${uid}`,
      );
    }
  }
  if (problems.length > 0) {
    throw new Error(
      `The reviewer cannot write its existing data: ${problems.join("; ")}. ` +
        "These volumes were created under a different REVIEWER_UID. Run `pnpm factory bootstrap` as the user they belong to, " +
        `or, to keep their contents and hand them to uid ${uid}, run for each volume: ` +
        `docker run --rm --volume=<volume>:/volume ${REVIEWER_BASE_IMAGE} chown -R ${uid}:${gid} /volume. ` +
        "Never remove these volumes: they hold Eve history and diagnostic evidence.",
    );
  }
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
