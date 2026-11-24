import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REVIEW_REQUEST_SCHEMA, type ReviewRequest } from "@access-guild/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  RepositoryAccessRefused,
  type RepositorySource,
  repositoryWorkspace,
  SnapshotUnavailable,
} from "./repository-workspace.ts";
import { reviewTools } from "./review-tools.ts";
import {
  createFixtureRepository,
  type FixtureRepository,
  fixtureGit,
} from "./test-support/fixture-repository.ts";
import { type GitHttpServer, startGitHttpServer } from "./test-support/git-http-server.ts";

const TOKEN = "ghs_fixturetoken0123456789abcdef";
let repo: FixtureRepository;
let server: GitHttpServer;
let root: string;

beforeEach(async () => {
  repo = createFixtureRepository();
  // As GitHub keeps it: the PR head under refs/pull, the contributor's branch elsewhere (a fork).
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

/** A capability source the way the bridge hands them out: each call is a fresh token. */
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

const prepare = (attemptId: string, req = request(), from = source()) =>
  repositoryWorkspace(root).prepare({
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
    const { files } = (await reviewTools(root).list_changed_files(
      {} as never,
      "review-1-e1-a1",
    )) as {
      files: { path: string }[];
    };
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

    // The PR moves on: a new head, admitted as a new task.
    fixtureGit(repo.dir, "checkout", "-q", "-b", "next", repo.headSha);
    fixtureGit(repo.dir, "commit", "-q", "--allow-empty", "-m", "follow-up");
    const next = fixtureGit(repo.dir, "rev-parse", "HEAD");
    fixtureGit(repo.dir, "update-ref", "refs/pull/12/head", next);
    fixtureGit(repo.dir, "checkout", "-q", "main");
    const second = await prepare("review-2-e1-a1", request(next));

    expect(second.gitDir).toBe(first.gitDir);
    expect(statSync(second.gitDir).ino).toBe(cache.ino);
    expect(second.headSha).toBe(next);
    const earlier = (await reviewTools(root).read_diff(
      { path: "src/payments.ts" } as never,
      "review-1-e1-a1",
    )) as {
      content: string;
    };
    expect(earlier.content).toContain("amount * 100");
    expect((await repositoryWorkspace(root).load("review-1-e1-a1"))?.headSha).toBe(repo.headSha);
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
    expect(await repositoryWorkspace(root).load("review-1-e1-a1")).toBeNull();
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
