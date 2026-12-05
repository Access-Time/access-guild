import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { REVIEW_REQUEST_SCHEMA, type ReviewRequest } from "@access-guild/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type GitHttpServer, startGitHttpServer } from "../../testing/git-http-server.ts";
import { changedFiles, fileDiff, type RepositorySnapshot } from "../repository-snapshot.ts";
import {
  RepositoryAccessRefused,
  type RepositorySource,
  repositoryWorkspace,
  SNAPSHOT_RETENTION_MS,
  type SnapshotStore,
  SnapshotUnavailable,
} from "./repository-workspace.ts";

const fixtureGit = (dir: string, ...args: string[]) =>
  execFileSync("git", args, {
    cwd: dir,
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "Fixture",
      GIT_AUTHOR_EMAIL: "fixture@example.test",
      GIT_COMMITTER_NAME: "Fixture",
      GIT_COMMITTER_EMAIL: "fixture@example.test",
    },
  })
    .toString()
    .trim();

interface FixtureRepository {
  dir: string;
  gitDir: string;
  baseSha: string;
  headSha: string;
}

function createFixtureRepository(): FixtureRepository {
  const dir = mkdtempSync(join(tmpdir(), "snapshot-fixture-"));
  const write = (path: string, content: string) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  };
  fixtureGit(dir, "init", "-q", "-b", "main");
  write("src/payments.ts", "export const refund = (amountCents: number) => amountCents;\n");
  fixtureGit(dir, "add", "-A");
  fixtureGit(dir, "commit", "-q", "-m", "base");
  const baseSha = fixtureGit(dir, "rev-parse", "HEAD");
  fixtureGit(dir, "checkout", "-q", "-b", "feature");
  write("src/payments.ts", "export const refund = (amount: number) => amount * 100;\n");
  fixtureGit(dir, "commit", "-q", "-am", "pr");
  const headSha = fixtureGit(dir, "rev-parse", "HEAD");
  fixtureGit(dir, "checkout", "-q", "main");
  return { dir, gitDir: join(dir, ".git"), baseSha, headSha };
}

function fileStore(root: string): SnapshotStore {
  const file = (attemptId: string) => join(root, "attempts", `${attemptId}.json`);
  return {
    async save(snapshot) {
      mkdirSync(join(root, "attempts"), { recursive: true });
      writeFileSync(file(snapshot.attemptId), JSON.stringify(snapshot));
    },
    async load(attemptId) {
      try {
        return JSON.parse(readFileSync(file(attemptId ?? ""), "utf8")) as RepositorySnapshot;
      } catch {
        return null;
      }
    },
  };
}

const TOKEN = "ghs_fixturetoken0123456789abcdef";
let repo: FixtureRepository;
let server: GitHttpServer;
let root: string;

beforeEach(async () => {
  repo = createFixtureRepository();
  fixtureGit(repo.dir, "update-ref", "refs/pull/12/head", repo.headSha);
  fixtureGit(repo.dir, "branch", "-D", "feature");
  server = await startGitHttpServer(repo.gitDir);
  server.tokens.add(TOKEN);
  root = mkdtempSync(join(tmpdir(), "review-workspace-"));
});

afterEach(() => server.close());

function request(headSha = repo.headSha): ReviewRequest {
  return {
    schema: REVIEW_REQUEST_SCHEMA,
    requestId: `github:1001:pr:12:head:${headSha}:automatic`,
    trigger: { kind: "automatic" },
    source: {
      kind: "github-webhook",
      event: "pull_request",
      action: "opened",
      deliveryId: "d-1",
      installationId: 77,
      receivedAt: "2026-11-24T10:00:00.000Z",
    },
    repository: { id: 1001, fullName: "acme/web", url: "https://github.com/acme/web" },
    pullRequest: {
      number: 12,
      url: "https://github.com/acme/web/pull/12",
      head: { sha: headSha, ref: "feature", repositoryFullName: "contributor/web" },
      base: { sha: repo.baseSha, ref: "main" },
      fromFork: true,
      checkoutRef: "refs/pull/12/head",
    },
    requirements: [],
  };
}

function source(tokens: string[] = [TOKEN]): RepositorySource & { asked: boolean[] } {
  const asked: boolean[] = [];
  return {
    asked,
    async remote({ refresh }) {
      asked.push(refresh);
      return {
        url: server.url,
        token: tokens[Math.min(asked.length - 1, tokens.length - 1)] ?? "",
        allowHttp: true,
      };
    },
    async ci() {
      return { ci: null, unavailable: "the installation cannot read checks" };
    },
  };
}

function filesUnder(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name));
}

const workspace = () => repositoryWorkspace(root, fileStore(root));

const prepare = (attemptId: string, req = request(), from: RepositorySource = source()) =>
  workspace().prepare({
    attemptId,
    request: req,
    source: from,
    signal: AbortSignal.timeout(30_000),
  });

describe("repository workspace for a review attempt", () => {
  it("clones a fork PR's exact head through the base repository on first use and binds it to the attempt", async () => {
    const snapshot = await prepare("review-1-e1-a1");

    expect(snapshot).toMatchObject({
      headSha: repo.headSha,
      baseSha: repo.baseSha,
      mergeBase: repo.baseSha,
    });
    expect(snapshot.ci).toBeNull();
    expect(snapshot.ciUnavailable).toMatch(/checks/);
    const bound = await workspace().load("review-1-e1-a1");
    expect(bound).toEqual(snapshot);
    const files = await changedFiles(snapshot);
    expect(files.map((file) => file.path)).toContain("src/payments.ts");
  });

  it("never writes the credential anywhere in the workspace and sends it only as a header", async () => {
    await prepare("review-1-e1-a1");

    for (const file of filesUnder(root)) expect(readFileSync(file).includes(TOKEN)).toBe(false);
    const sent = server.authorizations.filter(Boolean);
    expect(sent.length).toBeGreaterThan(0);
    expect(new Set(sent)).toEqual(
      new Set([`Basic ${Buffer.from(`x-access-token:${TOKEN}`).toString("base64")}`]),
    );
  });

  it("reuses the cache for a later attempt without changing what an earlier attempt sees", async () => {
    const first = await prepare("review-1-e1-a1");
    const cache = statSync(first.gitDir);

    fixtureGit(repo.dir, "checkout", "-q", "-b", "next", repo.headSha);
    fixtureGit(repo.dir, "commit", "-q", "--allow-empty", "-m", "follow-up");
    const next = fixtureGit(repo.dir, "rev-parse", "HEAD");
    fixtureGit(repo.dir, "update-ref", "refs/pull/12/head", next);
    fixtureGit(repo.dir, "checkout", "-q", "main");
    const second = await prepare("review-2-e1-a1", request(next));

    expect(second.gitDir).toBe(first.gitDir);
    expect(statSync(second.gitDir).ino).toBe(cache.ino);
    expect(second.headSha).toBe(next);
    const earlier = await workspace().load("review-1-e1-a1");
    expect(earlier?.headSha).toBe(repo.headSha);
    if (!earlier) throw new Error("the earlier attempt lost its snapshot");
    expect((await fileDiff(earlier, { path: "src/payments.ts" })).content).toContain(
      "amount * 100",
    );
  });

  it("still reviews the pinned head after the PR was force-pushed, fetching it by SHA", async () => {
    const pinned = repo.headSha;
    fixtureGit(repo.dir, "update-ref", "refs/pull/12/head", repo.baseSha);

    const snapshot = await prepare("review-1-e1-a1", request(pinned));
    expect(snapshot.headSha).toBe(pinned);
  });

  it("refuses to review a head commit the repository does not have, instead of another commit", async () => {
    const missing = "f".repeat(40);
    await expect(prepare("review-1-e1-a1", request(missing))).rejects.toBeInstanceOf(
      SnapshotUnavailable,
    );
    expect(await workspace().load("review-1-e1-a1")).toBeNull();
  });

  it("retries a remote that answers 5xx instead of reporting the snapshot unavailable", async () => {
    server.outage = 503;
    const failure = await prepare("review-1-e1-a1").catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(Error);
    expect(failure).not.toBeInstanceOf(SnapshotUnavailable);
    expect(failure).not.toBeInstanceOf(RepositoryAccessRefused);
    expect(String(failure)).toMatch(/503/);
    expect(await workspace().load("review-1-e1-a1")).toBeNull();
  });

  it("retries an unreachable remote instead of reporting the snapshot unavailable", async () => {
    const unreachable: RepositorySource = {
      remote: async () => ({
        url: "http://127.0.0.1:1/acme/web.git",
        token: TOKEN,
        allowHttp: true,
      }),
    };
    const failure = await prepare("review-1-e1-a1", request(), unreachable).catch(
      (error: unknown) => error,
    );

    expect(failure).toBeInstanceOf(Error);
    expect(failure).not.toBeInstanceOf(SnapshotUnavailable);
    expect(String(failure)).toMatch(/connect/i);
  });

  it("keeps a working cache when git cannot run for a moment", async () => {
    const first = await prepare("review-1-e1-a1");
    const cache = statSync(first.gitDir).ino;
    const path = process.env.PATH;
    process.env.PATH = "";
    try {
      await expect(prepare("review-2-e1-a1")).rejects.not.toBeInstanceOf(SnapshotUnavailable);
    } finally {
      process.env.PATH = path;
    }

    expect(statSync(first.gitDir).ino).toBe(cache);
    expect((await prepare("review-2-e1-a1")).headSha).toBe(repo.headSha);
  });

  it("asks for a fresh capability once when the remote refuses an expired one", async () => {
    const from = source(["ghs_expired", TOKEN]);
    const snapshot = await prepare("review-1-e1-a1", request(), from);

    expect(snapshot.headSha).toBe(repo.headSha);
    expect(from.asked).toEqual([false, true]);
  });

  it("reports refused access when even a fresh capability is refused", async () => {
    await expect(
      prepare("review-1-e1-a1", request(), source(["ghs_revoked"])),
    ).rejects.toBeInstanceOf(RepositoryAccessRefused);
  });

  it("replaces a cache left broken by an interrupted first clone", async () => {
    mkdirSync(join(root, "cache", "1001.git", "objects"), { recursive: true });
    const snapshot = await prepare("review-1-e1-a1");
    expect(snapshot.headSha).toBe(repo.headSha);
    expect(
      execFileSync("git", [`--git-dir=${snapshot.gitDir}`, "cat-file", "-t", repo.headSha])
        .toString()
        .trim(),
    ).toBe("commit");
  });
});

const DAY_MS = 24 * 60 * 60 * 1000;

function age(dir: string, days: number): void {
  const when = new Date(Date.now() - days * DAY_MS);
  for (const file of filesUnder(dir)) utimesSync(file, when, when);
}

const snapshotRefs = (gitDir: string) =>
  execFileSync("git", [`--git-dir=${gitDir}`, "for-each-ref", "--format=%(refname)"])
    .toString()
    .split("\n")
    .filter(Boolean);

const hasCommit = (gitDir: string, sha: string) => {
  try {
    execFileSync("git", [`--git-dir=${gitDir}`, "cat-file", "-e", `${sha}^{commit}`], {
      stdio: "ignore",
    });
    return true;
  } catch {
    return false;
  }
};

const sweep = (now?: number) =>
  workspace().sweep({ signal: AbortSignal.timeout(30_000), ...(now ? { now } : {}) });

describe("sweeping the workspace volume", () => {
  it("keeps a recent attempt's files, pins and commits", async () => {
    const snapshot = await prepare("review-1-e1-a1");
    age(join(snapshot.gitDir, "objects"), 10);

    const swept = await sweep();

    expect(swept).toEqual({ attemptFiles: 0, pins: 0, caches: 1, failures: [] });
    expect(await workspace().load("review-1-e1-a1")).toEqual(snapshot);
    expect(snapshotRefs(snapshot.gitDir).filter((ref) => ref.includes("/snapshots/"))).toHaveLength(
      2,
    );
    expect(hasCommit(snapshot.gitDir, repo.headSha)).toBe(true);
  });

  it("removes attempt files and pins older than the retention and collects their commits", async () => {
    const snapshot = await prepare("review-1-e1-a1");
    writeFileSync(join(root, "attempts", "review-1-e1-a1.reads.jsonl"), "{}\n");
    age(join(snapshot.gitDir, "objects"), 10);

    const swept = await sweep(Date.now() + SNAPSHOT_RETENTION_MS + DAY_MS);

    expect(swept).toEqual({ attemptFiles: 2, pins: 2, caches: 1, failures: [] });
    expect(readdirSync(join(root, "attempts"))).toEqual([]);
    expect(snapshotRefs(snapshot.gitDir)).toEqual([]);
    expect(hasCommit(snapshot.gitDir, repo.headSha)).toBe(false);
  });

  it("reports a broken cache and still sweeps the others", async () => {
    const snapshot = await prepare("review-1-e1-a1");
    mkdirSync(join(root, "cache", "999.git"));

    const swept = await sweep(Date.now() + SNAPSHOT_RETENTION_MS + DAY_MS);

    expect(swept.caches).toBe(1);
    expect(swept.failures).toEqual([expect.stringMatching(/^999\.git: /)]);
    expect(snapshotRefs(snapshot.gitDir)).toEqual([]);
  });

  it("does nothing on an empty volume", async () => {
    expect(existsSync(join(root, "cache"))).toBe(false);
    expect(await sweep()).toEqual({ attemptFiles: 0, pins: 0, caches: 0, failures: [] });
  });
});
