import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REVIEW_REQUEST_SCHEMA, type ReviewRequest } from "@access-guild/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { stagedFixtureFor } from "./board-acceptance.ts";
import {
  BOARD_VERIFY_BRANCHES,
  type BoardVerifyRepository,
  boardVerifyRepository,
} from "./review-acceptance.ts";

let repo: BoardVerifyRepository | undefined;
afterEach(() => repo?.dispose());

/** The refs a base64 bundle carries, as `git bundle list-heads` prints them. */
function headsOf(bundle: string): Record<string, string> {
  const dir = mkdtempSync(join(tmpdir(), "board-verify-bundle-"));
  try {
    const path = join(dir, "fixture.bundle");
    writeFileSync(path, Buffer.from(bundle, "base64"));
    const listed = execFileSync("git", ["bundle", "list-heads", path]).toString().trim();
    return Object.fromEntries(
      listed.split("\n").map((line) => {
        const [sha, ref] = line.split(" ");
        return [ref, sha];
      }),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The bridge's review request for a manual review of the fixture PR in an acceptance repository. */
function bridgeRequest(fixture: BoardVerifyRepository, number: number, baseRef: string) {
  const url = "https://github.com/acme/acceptance";
  const request: ReviewRequest = {
    schema: REVIEW_REQUEST_SCHEMA,
    requestId: `github:1001:pr:${number}:manual:9200000001`,
    trigger: {
      kind: "manual",
      commentId: 9_200_000_001,
      commentUrl: `${url}/pull/${number}#issuecomment-9200000001`,
      requestedBy: { login: "maintainer", id: 501 },
      authorization: { kind: "repository-permission", role: "write" },
    },
    source: {
      kind: "github-webhook",
      event: "issue_comment",
      action: "created",
      deliveryId: "acceptance-1",
      installationId: 77,
      receivedAt: new Date().toISOString(),
    },
    repository: { id: 1001, fullName: "acme/acceptance", url },
    pullRequest: {
      number,
      url: `${url}/pull/${number}`,
      head: {
        sha: fixture.headSha,
        ref: "board-verify-change",
        repositoryFullName: "acme/acceptance",
      },
      base: { sha: fixture.baseSha, ref: baseRef },
      fromFork: false,
      checkoutRef: `refs/pull/${number}/head`,
    },
    requirements: [],
  };
  return request;
}

describe("board-verify's fixture", () => {
  it("has the same pinned commits on every run, so a PR pushed from it once keeps matching", () => {
    repo = boardVerifyRepository();
    const again = boardVerifyRepository();
    try {
      expect({ base: again.baseSha, head: again.headSha }).toEqual({
        base: repo.baseSha,
        head: repo.headSha,
      });
    } finally {
      again.dispose();
    }
  });

  it("is staged for a bridge request of a PR at its commits, keyed by the bridge's request id", () => {
    repo = boardVerifyRepository();
    const request = bridgeRequest(repo, 4242, "board-verify-base");

    const staged = stagedFixtureFor(request, repo);

    expect(staged).toMatchObject({
      requestId: request.requestId,
      repository: { id: 1001, fullName: "acme/acceptance" },
      pullRequest: {
        number: 4242,
        baseRef: "board-verify-base",
        baseSha: repo.baseSha,
        headSha: repo.headSha,
      },
    });
    expect(headsOf(staged?.bundle ?? "")).toEqual({
      "refs/heads/board-verify-base": repo.baseSha,
      "refs/pull/4242/head": repo.headSha,
    });
  });

  it("is not staged for a PR at other commits", () => {
    repo = boardVerifyRepository();
    const request = bridgeRequest(repo, 7, "main");
    request.pullRequest.head.sha = "c".repeat(40);

    expect(stagedFixtureFor(request, repo)).toBeNull();
  });

  it("is written for the operator to push as the acceptance PR's base and head branches", () => {
    repo = boardVerifyRepository();
    const dir = mkdtempSync(join(tmpdir(), "board-verify-push-"));
    try {
      repo.writeTo(join(dir, "fixture"));
      const branch = (name: string) =>
        execFileSync("git", ["-C", join(dir, "fixture"), "rev-parse", name])
          .toString()
          .trim();
      expect(branch(BOARD_VERIFY_BRANCHES.base)).toBe(repo.baseSha);
      expect(branch(BOARD_VERIFY_BRANCHES.head)).toBe(repo.headSha);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
