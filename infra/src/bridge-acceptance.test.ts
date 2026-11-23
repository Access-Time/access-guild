import {
  delivery,
  issueCommentEvent,
  pullRequestEvent,
  WEBHOOK_SECRET,
} from "@access-guild/github/deliveries";
import { BRIDGE_PRINCIPAL, type Rehearsal, startRehearsal } from "@access-guild/github/rehearsal";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { type BridgeAcceptanceOptions, bridgeAcceptance } from "./bridge-acceptance.ts";

/**
 * Rehearses `pnpm factory bridge-verify` against the built bridge function, the GitHub double
 * and a local Board, so the operator's hosted run is not its first run. Hosted acceptance itself
 * needs the deployed bridge, the real App and the team's Board.
 */
const repo = { owner: "acme", repo: "web", repositoryId: 1001 };
const OPENED = { ...repo, number: 12, headSha: "1".repeat(40), baseSha: "2".repeat(40) };
const DRAFT = { ...OPENED, number: 13, draft: true };
const FORK = { ...OPENED, number: 14, fork: { fullName: "contributor/web", id: 5005 } };
const UNCHANGED = { ...OPENED, number: 15 };

let rehearsal: Rehearsal;
let options: BridgeAcceptanceOptions;

/** A delivery as GitHub itself sends it to the bridge. */
async function githubDelivers(event: Record<string, unknown>) {
  const sent = delivery(event);
  const response = await fetch(rehearsal.webhookUrl, {
    method: "POST",
    headers: sent.headers,
    body: await sent.text(),
  });
  expect(response.status).toBe(202);
}

beforeAll(async () => {
  rehearsal = await startRehearsal();
  rehearsal.github.install(77, [repo.repositoryId]);
  for (const pr of [OPENED, DRAFT, FORK, UNCHANGED]) rehearsal.github.addPullRequest(pr);
  rehearsal.github.grantRole(repo.repositoryId, "maintainer", "write");
  rehearsal.github.grantRole(repo.repositoryId, "reader", "read");
  const maintainerAsks = (pr: typeof OPENED, commentId: number) =>
    issueCommentEvent(pr, {
      commentId,
      body: "@reviewer review",
      author: { login: "maintainer", id: 501 },
    });
  // GitHub's own deliveries: the PR opened and a maintainer asked for a re-review; the operator
  // pushed a commit, superseding both, and the maintainer asked again for the new head.
  await githubDelivers(pullRequestEvent(OPENED));
  await githubDelivers(maintainerAsks(OPENED, 7001));
  const pushed = { ...OPENED, headSha: "3".repeat(40) };
  rehearsal.github.addPullRequest(pushed);
  await githubDelivers(pullRequestEvent(pushed, { action: "synchronize" }));
  await githubDelivers(maintainerAsks(pushed, 7002));
  await githubDelivers(pullRequestEvent(UNCHANGED));
  options = {
    manual: true,
    readOnlyCaller: "reader",
    url: rehearsal.webhookUrl,
    repository: "acme/web",
    pr: OPENED.number,
    webhookSecret: WEBHOOK_SECRET,
    channel: "review",
    producer: BRIDGE_PRINCIPAL,
    waitSeconds: 0,
    draftPr: DRAFT.number,
    forkPr: FORK.number,
    disallowedRepository: "acme/secret-project",
    expectSupersession: true,
  };
}, 30_000);

afterAll(() => rehearsal.close());

describe("bridge acceptance", () => {
  it("passes against a bridge that admits, rejects and deduplicates correctly", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    const passed = await bridgeAcceptance(options, {
      board: rehearsal.team,
      reviewerRunning: () => false,
    });

    const lines = log.mock.calls.map(([line]) => String(line));
    log.mockRestore();
    expect(lines.filter((line) => line.startsWith("FAIL"))).toEqual([]);
    expect(passed).toBe(true);
    expect(lines.join("\n")).not.toContain(WEBHOOK_SECRET);
  }, 30_000);

  it("fails when the task's owner is not the whitelisted producer", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    const passed = await bridgeAcceptance(
      { ...options, producer: "vercel:project:prj_other:production" },
      { board: rehearsal.team, reviewerRunning: () => false },
    );

    log.mockRestore();
    expect(passed).toBe(false);
  }, 30_000);

  it("fails when supersession is expected but the PR never had another head", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    const { draftPr: _draft, forkPr: _fork, ...single } = options;
    const passed = await bridgeAcceptance(
      { ...single, pr: UNCHANGED.number, manual: false },
      { board: rehearsal.team, reviewerRunning: () => false },
    );

    const failed = log.mock.calls.map(([line]) => String(line)).filter((l) => l.startsWith("FAIL"));
    log.mockRestore();
    expect(passed).toBe(false);
    expect(failed).toEqual([expect.stringContaining("older head's task is superseded")]);
  }, 30_000);

  it("fails when the Docker reviewer is running during admission", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    const passed = await bridgeAcceptance(options, {
      board: rehearsal.team,
      reviewerRunning: () => true,
    });

    log.mockRestore();
    expect(passed).toBe(false);
  }, 30_000);

  it("fails when a caller presented as read-only can request a review", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    const passed = await bridgeAcceptance(
      { ...options, readOnlyCaller: "maintainer" },
      { board: rehearsal.team, reviewerRunning: () => false },
    );

    const failed = log.mock.calls.map(([line]) => String(line)).filter((l) => l.startsWith("FAIL"));
    log.mockRestore();
    expect(passed).toBe(false);
    expect(failed).toEqual([
      expect.stringContaining("read-only caller's command is refused"),
      expect.stringContaining("refused and unrelated comments created no task"),
    ]);
  }, 30_000);
});
