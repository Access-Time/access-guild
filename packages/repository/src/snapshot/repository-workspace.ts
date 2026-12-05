import { mkdir, readdir, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import type { CiEvidence, RepositorySnapshot } from "../repository-snapshot.ts";
import {
  GitAuthFailure,
  GitFailure,
  GitNotRepository,
  GitRemoteObjectMissing,
  git,
} from "./git.ts";

export const SNAPSHOT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

const UNREACHABLE_OBJECT_GRACE = "1.day.ago";

const REF_NAMESPACE = "refs/access-guild";
const SNAPSHOT_PINS = `${REF_NAMESPACE}/snapshots`;
const PULL_REFS = `${REF_NAMESPACE}/pull`;
const BASE_REFS = `${REF_NAMESPACE}/base`;
const FETCHED_REFS = [PULL_REFS, BASE_REFS];

export interface RepositoryRemote {
  url: string;
  token?: string;
  allowHttp?: boolean;
  allowFile?: boolean;
}

export interface GitHubReader {
  repository: string;
  pullRequest(number: number): Promise<{ title: string; body: string; updatedAt: string }>;
  issue(number: number): Promise<{
    title: string;
    body: string;
    state: string;
    updatedAt: string;
    comments: { author: string; body: string; createdAt: string }[];
  }>;
  file(path: string, ref: string): Promise<{ content: Buffer; sha: string }>;
}

export interface RepositorySource {
  remote(options: { refresh: boolean }): Promise<RepositoryRemote>;
  ci?(): Promise<{ ci: CiEvidence | null; unavailable?: string }>;
  github?: GitHubReader;
}

export class SnapshotUnavailable extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SnapshotUnavailable";
  }
}

export class RepositoryAccessRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RepositoryAccessRefused";
  }
}

export interface SnapshotRequest {
  repository: { id: number; fullName: string };
  pullRequest: {
    number: number;
    checkoutRef: string;
    base: { ref: string; sha: string };
    head: { sha: string };
  };
}

export interface SnapshotStore {
  save(snapshot: RepositorySnapshot): Promise<void>;
  load(attemptId: string | null | undefined): Promise<RepositorySnapshot | null>;
}

export interface SweepOptions {
  signal: AbortSignal;
  now?: number;
}

export interface SweepResult {
  attemptFiles: number;
  pins: number;
  caches: number;
  failures: string[];
}

const queues = new Map<string, Promise<unknown>>();

function serially<T>(gitDir: string, work: () => Promise<T>): Promise<T> {
  const previous = queues.get(gitDir) ?? Promise.resolve();
  const next = previous.then(work, work);
  queues.set(
    gitDir,
    next.catch(() => {}),
  );
  return next;
}

export interface PrepareInput {
  attemptId: string;
  request: SnapshotRequest;
  source: RepositorySource;
  signal: AbortSignal;
}

export function repositoryWorkspace(root: string, store: SnapshotStore) {
  const cacheDir = join(root, "cache");
  const gitDirOf = (repositoryId: number) => join(cacheDir, `${repositoryId}.git`);

  async function has(gitDir: string, sha: string): Promise<boolean> {
    try {
      await git(["cat-file", "-e", `${sha}^{commit}`], { gitDir });
      return true;
    } catch (error) {
      if (error instanceof GitFailure && error.exitCode !== null) return false;
      throw error;
    }
  }

  async function usableCache(gitDir: string): Promise<boolean> {
    try {
      const { stdout } = await git(["rev-parse", "--is-bare-repository"], { gitDir });
      return stdout.toString().trim() === "true";
    } catch (error) {
      if (error instanceof GitNotRepository) return false;
      throw error;
    }
  }

  async function openCache(gitDir: string): Promise<string> {
    if (await usableCache(gitDir)) return gitDir;
    await rm(gitDir, { recursive: true, force: true });
    const building = `${gitDir}.${process.pid}.init`;
    await rm(building, { recursive: true, force: true });
    await mkdir(cacheDir, { recursive: true });
    await git(["init", "--quiet", "--bare", building]);
    await rename(building, gitDir);
    return gitDir;
  }

  function remotes(source: RepositorySource) {
    let current: Promise<RepositoryRemote> | null = null;
    return (refresh: boolean) => {
      if (refresh || !current) current = source.remote({ refresh });
      return current;
    };
  }

  async function fetch(
    gitDir: string,
    remoteOf: (refresh: boolean) => Promise<RepositoryRemote>,
    refspecs: string[],
    signal: AbortSignal,
  ): Promise<void> {
    for (const refresh of [false, true]) {
      const remote = await remoteOf(refresh);
      const config: Record<string, string> = {};
      if (remote.token) {
        const basic = Buffer.from(`x-access-token:${remote.token}`).toString("base64");
        config["http.extraHeader"] = `Authorization: Basic ${basic}`;
      }
      if (remote.allowHttp) config["protocol.http.allow"] = "always";
      if (remote.allowFile) config["protocol.file.allow"] = "always";
      try {
        await git(
          ["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", remote.url, ...refspecs],
          {
            gitDir,
            config,
            signal,
            timeoutMs: 600_000,
            redact: remote.token ? [remote.token] : [],
          },
        );
        return;
      } catch (error) {
        if (!(error instanceof GitAuthFailure)) throw error;
        if (refresh) throw new RepositoryAccessRefused(error.message);
      }
    }
  }

  async function fetchIfPresent(
    gitDir: string,
    remoteOf: (refresh: boolean) => Promise<RepositoryRemote>,
    refspecs: string[],
    signal: AbortSignal,
  ): Promise<void> {
    try {
      await fetch(gitDir, remoteOf, refspecs, signal);
    } catch (error) {
      if (!(error instanceof GitRemoteObjectMissing)) throw error;
    }
  }

  async function obtain(gitDir: string, input: PrepareInput): Promise<void> {
    const { request, signal } = input;
    const { pullRequest } = request;
    const remoteOf = remotes(input.source);
    const missing = async () =>
      (
        await Promise.all(
          [pullRequest.base.sha, pullRequest.head.sha].map(async (sha) =>
            (await has(gitDir, sha)) ? null : sha,
          ),
        )
      ).filter((sha): sha is string => sha !== null);
    if ((await missing()).length === 0) return;
    const attempts = [
      [`+${pullRequest.checkoutRef}:${PULL_REFS}/${pullRequest.number}/head`],
      [`+refs/heads/${pullRequest.base.ref}:${BASE_REFS}/${pullRequest.base.ref}`],
    ];
    for (const refspecs of attempts) await fetchIfPresent(gitDir, remoteOf, refspecs, signal);
    for (const sha of await missing()) await fetchIfPresent(gitDir, remoteOf, [sha], signal);
    const absent = await missing();
    if (absent.length > 0) {
      throw new SnapshotUnavailable(
        `${request.repository.fullName} has no commit ${absent.join(", ")} for PR #${pullRequest.number}; no other commit was used instead`,
      );
    }
  }

  return {
    root,
    load: (attemptId: string) => store.load(attemptId),

    async prepare(input: PrepareInput): Promise<RepositorySnapshot> {
      const { attemptId, request } = input;
      const { pullRequest, repository } = request;
      const existing = await store.load(attemptId);
      if (
        existing &&
        existing.headSha === pullRequest.head.sha &&
        existing.baseSha === pullRequest.base.sha &&
        (await has(existing.gitDir, existing.headSha))
      ) {
        return existing;
      }
      const gitDir = gitDirOf(repository.id);
      return serially(gitDir, async () => {
        await openCache(gitDir);
        await obtain(gitDir, input);
        const pin = `${SNAPSHOT_PINS}/${Date.now()}/${pullRequest.head.sha}`;
        for (const [name, sha] of [
          ["head", pullRequest.head.sha],
          ["base", pullRequest.base.sha],
        ] as const) {
          await git(["update-ref", `${pin}/${name}`, sha], { gitDir });
        }
        const mergeBase = await git(["merge-base", pullRequest.base.sha, pullRequest.head.sha], {
          gitDir,
          okExitCodes: [1],
        });
        const ci = input.source.ci
          ? await input.source
              .ci()
              .catch(() => ({ ci: null, unavailable: "CI results could not be read." }))
          : { ci: null, unavailable: "No CI source is configured." };
        const snapshot: RepositorySnapshot = {
          attemptId,
          repository: { id: repository.id, fullName: repository.fullName },
          pullRequest: { number: pullRequest.number },
          gitDir,
          baseRef: pullRequest.base.ref,
          baseSha: pullRequest.base.sha,
          headSha: pullRequest.head.sha,
          mergeBase: mergeBase.stdout.toString().trim() || pullRequest.base.sha,
          ci: ci.ci,
          ...(ci.ci === null && ci.unavailable ? { ciUnavailable: ci.unavailable } : {}),
        };
        await store.save(snapshot);
        return snapshot;
      });
    },

    async sweep({ signal, now = Date.now() }: SweepOptions): Promise<SweepResult> {
      const cutoff = now - SNAPSHOT_RETENTION_MS;
      const attemptFiles = await sweepAttemptFiles(join(root, "attempts"), cutoff);
      let pins = 0;
      let caches = 0;
      const failures: string[] = [];
      for (const name of await entries(cacheDir)) {
        const path = join(cacheDir, name);
        if (name.endsWith(".init")) {
          if (await olderThan(path, cutoff)) await rm(path, { recursive: true, force: true });
          continue;
        }
        if (!name.endsWith(".git")) continue;
        try {
          pins += await serially(path, () => sweepCache(path, cutoff, signal));
          caches++;
        } catch (error) {
          failures.push(`${name}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      return { attemptFiles, pins, caches, failures };
    },
  };
}

async function entries(dir: string): Promise<string[]> {
  try {
    return await readdir(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

async function olderThan(path: string, cutoff: number): Promise<boolean> {
  try {
    return (await stat(path)).mtimeMs < cutoff;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

async function sweepAttemptFiles(dir: string, cutoff: number): Promise<number> {
  let removed = 0;
  for (const name of await entries(dir)) {
    const path = join(dir, name);
    if (!(await olderThan(path, cutoff))) continue;
    await rm(path, { force: true });
    removed++;
  }
  return removed;
}

async function sweepCache(gitDir: string, cutoff: number, signal: AbortSignal): Promise<number> {
  const { stdout } = await git(
    ["for-each-ref", "--format=%(refname)", SNAPSHOT_PINS, ...FETCHED_REFS],
    { gitDir, signal },
  );
  const stale = stdout
    .toString()
    .split("\n")
    .filter((ref) => ref && staleRef(ref, cutoff));
  if (stale.length > 0) {
    await git(["update-ref", "--stdin"], {
      gitDir,
      signal,
      input: stale.map((ref) => `delete ${ref}\n`).join(""),
    });
  }
  await git(["gc", "--quiet", `--prune=${UNREACHABLE_OBJECT_GRACE}`], {
    gitDir,
    signal,
    timeoutMs: 1_800_000,
  });
  return stale.filter((ref) => ref.startsWith(`${SNAPSHOT_PINS}/`)).length;
}

function staleRef(ref: string, cutoff: number): boolean {
  if (!ref.startsWith(`${SNAPSHOT_PINS}/`)) return true;
  const pinnedAt = Number(ref.slice(SNAPSHOT_PINS.length + 1).split("/")[0]);
  return !Number.isFinite(pinnedAt) || pinnedAt < cutoff;
}

export type RepositoryWorkspace = ReturnType<typeof repositoryWorkspace>;
