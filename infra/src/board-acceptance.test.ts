import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatReviewTaskText, parseReviewTaskText } from "@access-guild/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { boardVerifyRequests } from "./board-acceptance.ts";
import { type BoardVerifyRepository, boardVerifyRepository } from "./review-acceptance.ts";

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

describe("board-verify review tasks", () => {
  it("are valid review requests the reviewer can review from the fixture staged for each", () => {
    repo = boardVerifyRepository();
    const requests = boardVerifyRequests("20261124-abc", repo);
    const { request, staged } = requests("recovery-stored-report,-never", 4242);

    expect(parseReviewTaskText(formatReviewTaskText(request))).toEqual(request);
    expect(request.requestId).toBe("board-verify:20261124-abc:recovery-stored-report,-never");
    expect(request.pullRequest.checkoutRef).toBe("refs/pull/4242/head");
    expect(staged).toMatchObject({
      requestId: request.requestId,
      repository: { id: request.repository.id, fullName: request.repository.fullName },
      pullRequest: {
        number: 4242,
        baseRef: request.pullRequest.base.ref,
        baseSha: request.pullRequest.base.sha,
        headSha: request.pullRequest.head.sha,
      },
    });
    expect(headsOf(staged.bundle)).toEqual({
      "refs/heads/main": request.pullRequest.base.sha,
      "refs/pull/4242/head": request.pullRequest.head.sha,
    });
  });

  it("give every task its own PR number and request id over the same pinned commits", () => {
    repo = boardVerifyRepository();
    const requests = boardVerifyRequests("run", repo);
    const first = requests("trusted", 7);
    const second = requests("claim-loss", 8);

    expect(first.request.requestId).not.toBe(second.request.requestId);
    expect(headsOf(second.staged.bundle)["refs/pull/8/head"]).toBe(repo.headSha);
    expect(second.request.pullRequest.base.sha).toBe(first.request.pullRequest.base.sha);
  });
});
