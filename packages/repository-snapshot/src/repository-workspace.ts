import { mkdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { GitAuthFailure, GitFailure, git } from "./git.ts";
import type { CiEvidence, RepositorySnapshot } from "./repository-snapshot.ts";

/**
 * Where to fetch a repository from, with the short-lived credential for it. Held in memory only:
 * the token travels to git as a per-command header, never into a file, URL or log.
 */
export interface RepositoryRemote {
  url: string;
  token?: string;
  /** Plain HTTP (local test servers only). */
  allowHttp?: boolean;
  /** A local path or git bundle (acceptance fixtures only). */
  allowFile?: boolean;
}

/**
 * GitHub content of the task's repository, read by trusted agent code with the same capability
 * as the snapshot: requirement sources and the PR's description. Each read throws
 * `SourceUnavailable` with the reason when the content cannot be read (no permission, not found);
 * other errors are transient.
 */
export interface GitHubReader {
  /** The one repository the access covers; content anywhere else is outside it. */
  repository: string;
  pullRequest(number: number): Promise<{ title: string; body: string; updatedAt: string }>;
  issue(number: number): Promise<{
    title: string;
    body: string;
    state: string;
    updatedAt: string;
    comments: { author: string; body: string; createdAt: string }[];
  }>;
  /** A file at a ref (branch, tag or commit); `sha` is its blob. */
  file(path: string, ref: string): Promise<{ content: Buffer; sha: string }>;
}

/** Hands out remotes for one task, and existing CI results with the same capability. */
export interface RepositorySource {
  /** `refresh`: the previous credential was refused; get a new one. */
  remote(options: { refresh: boolean }): Promise<RepositoryRemote>;
  ci?(): Promise<{ ci: CiEvidence | null; unavailable?: string }>;
  /** Requirement sources in the repository, when this source can read GitHub. */
  github?: GitHubReader;
}

/** The pinned commits cannot be obtained: the work must not go on against anything else. */
export class SnapshotUnavailable extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SnapshotUnavailable";
  }
}

/**
 * Access to this task's repository was refused: the remote refused even a freshly issued
 * capability, or the bridge refused to grant one for this task (repository not enabled, App not
 * installed or lacking Contents read, task not bridge-admitted). Other tasks may still be served.
 */
export class RepositoryAccessRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RepositoryAccessRefused";
  }
}

/** The pull request a snapshot pins, as the review request names it. */
export interface SnapshotRequest {
  repository: { id: number; fullName: string };
  pullRequest: {
    number: number;
    /** The ref the PR's head is fetched from through the base repository (`refs/pull/<n>/head`). */
    checkoutRef: string;
    base: { ref: string; sha: string };
    head: { sha: string };
  };
}

/**
 * Where snapshot bindings are recorded, by attempt id. The agent owns the record format and the
 * attempt ids; a missing or unreadable record loads as null.
 */
export interface SnapshotStore {
  save(snapshot: RepositorySnapshot): Promise<void>;
  load(attemptId: string | null | undefined): Promise<RepositorySnapshot | null>;
}

export interface PrepareInput {
  attemptId: string;
  request: SnapshotRequest;
  source: RepositorySource;
  signal: AbortSignal;
}

/**
 * Repository caches and per-attempt snapshots under `root` (an agent volume). A repository is
 * cloned (bare, never checked out) on first use and fetched into afterwards; each attempt gets a
 * snapshot bound to its exact base and head commits, verified to exist, pinned by refs and
 * recorded in `store` for the agent's tools. Attempts never share mutable state: a later fetch
 * only adds objects and refs, and every read names its commit by SHA.
 */
export function repositoryWorkspace(root: string, store: SnapshotStore) {
  const queues = new Map<number, Promise<unknown>>();

  /** One preparation per repository at a time within the process. */
  function serially<T>(repositoryId: number, work: () => Promise<T>): Promise<T> {
    const previous = queues.get(repositoryId) ?? Promise.resolve();
    const next = previous.then(work, work);
    queues.set(
      repositoryId,
      next.catch(() => {}),
    );
    return next;
  }

  async function has(gitDir: string, sha: string): Promise<boolean> {
    try {
      await git(["cat-file", "-e", `${sha}^{commit}`], { gitDir });
      return true;
    } catch {
      return false;
    }
  }

  async function usableCache(gitDir: string): Promise<boolean> {
    try {
      const { stdout } = await git(["rev-parse", "--is-bare-repository"], { gitDir });
      return stdout.toString().trim() === "true";
    } catch {
      return false;
    }
  }

  async function openCache(repositoryId: number): Promise<string> {
    const gitDir = join(root, "cache", `${repositoryId}.git`);
    if (await usableCache(gitDir)) return gitDir;
    // Absent, or left broken by an interrupted first clone: it is only a cache, so start over.
    await rm(gitDir, { recursive: true, force: true });
    const building = `${gitDir}.${process.pid}.init`;
    await rm(building, { recursive: true, force: true });
    await mkdir(join(root, "cache"), { recursive: true });
    await git(["init", "--quiet", "--bare", building]);
    await rename(building, gitDir);
    return gitDir;
  }

  /** A preparation keeps the remote it was given until the remote refuses it. */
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

  /** Fetches what is missing, tolerating refs that no longer exist (a deleted branch, a closed PR). */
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
      [`+${pullRequest.checkoutRef}:refs/review/pull/${pullRequest.number}/head`],
      [`+refs/heads/${pullRequest.base.ref}:refs/review/base/${pullRequest.base.ref}`],
    ];
    for (const refspecs of attempts) {
      try {
        await fetch(gitDir, remoteOf, refspecs, signal);
      } catch (error) {
        if (!(error instanceof GitFailure)) throw error;
      }
    }
    // A force-pushed head or a moved base: ask for the pinned commits themselves.
    for (const sha of await missing()) {
      try {
        await fetch(gitDir, remoteOf, [sha], signal);
      } catch (error) {
        if (!(error instanceof GitFailure)) throw error;
      }
    }
    const absent = await missing();
    if (absent.length > 0) {
      throw new SnapshotUnavailable(
        `${request.repository.fullName} has no commit ${absent.join(", ")} for PR #${pullRequest.number}; it was not reviewed against any other commit`,
      );
    }
  }

  return {
    /** The workspace volume: attempt records beside the snapshots live under it. */
    root,
    /** The snapshot an attempt was bound to, if any. */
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
      return serially(repository.id, async () => {
        const gitDir = await openCache(repository.id);
        await obtain(gitDir, input);
        // Pin the snapshot's commits, so nothing that prunes unreachable objects can lose them.
        for (const [name, sha] of [
          ["head", pullRequest.head.sha],
          ["base", pullRequest.base.sha],
        ] as const) {
          await git(["update-ref", `refs/review/snapshots/${pullRequest.head.sha}/${name}`, sha], {
            gitDir,
          });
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
          // Unrelated histories have no merge base: the diff then runs from the base commit.
          mergeBase: mergeBase.stdout.toString().trim() || pullRequest.base.sha,
          ci: ci.ci,
          ...(ci.ci === null && ci.unavailable ? { ciUnavailable: ci.unavailable } : {}),
        };
        await store.save(snapshot);
        return snapshot;
      });
    },
  };
}

export type RepositoryWorkspace = ReturnType<typeof repositoryWorkspace>;
