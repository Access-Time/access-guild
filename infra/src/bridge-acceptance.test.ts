import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { delivery, pullRequestEvent, WEBHOOK_SECRET } from "@access-guild/bridge/deliveries";
import { BRIDGE_PRINCIPAL, type Rehearsal, startRehearsal } from "@access-guild/bridge/rehearsal";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  type BridgeAcceptanceDependencies,
  type BridgeAcceptanceOptions,
  bridgeAcceptance,
} from "./bridge-acceptance.ts";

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
/** The session token of the reviewer machine paired with the rehearsal's bridge. */
let sessionToken: string;
let options: BridgeAcceptanceOptions;
let deps: BridgeAcceptanceDependencies;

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
  // The installation accepted Contents read as well, which the reviewer's repository access needs.
  rehearsal.github.install(77, [repo.repositoryId], {
    metadata: "read",
    pull_requests: "read",
    issues: "read",
    contents: "read",
  });
  for (const pr of [OPENED, DRAFT, FORK, UNCHANGED]) rehearsal.github.addPullRequest(pr);
  // GitHub's own deliveries: the PR opened, then the operator pushed a commit, superseding the
  // first head's task.
  await githubDelivers(pullRequestEvent(OPENED));
  const pushed = { ...OPENED, headSha: "3".repeat(40) };
  rehearsal.github.addPullRequest(pushed);
  await githubDelivers(pullRequestEvent(pushed, { action: "synchronize" }));
  await githubDelivers(pullRequestEvent(UNCHANGED));
  ({ sessionToken } = await rehearsal.pairReviewer("bridge-verify"));
  deps = { board: rehearsal.team, reviewerRunning: () => false };
  options = {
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
    repositoryAccess: {
      url: rehearsal.repositoryAccessUrl,
      gatewayUrl: rehearsal.boardGatewayUrl,
      key: sessionToken,
      githubApiUrl: rehearsal.github.url,
    },
  };
}, 30_000);

afterAll(() => rehearsal.close());

describe("bridge acceptance", () => {
  it("passes against a bridge that admits, rejects and deduplicates correctly", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    const passed = await bridgeAcceptance(options, deps);

    const lines = log.mock.calls.map(([line]) => String(line));
    log.mockRestore();
    expect(lines.filter((line) => line.startsWith("FAIL"))).toEqual([]);
    expect(passed).toBe(true);
    expect(lines.join("\n")).not.toContain(WEBHOOK_SECRET);
    expect(lines.join("\n")).not.toContain(sessionToken);
    for (const token of rehearsal.github.mintedTokens)
      expect(lines.join("\n")).not.toContain(token);
    expect(lines).toContainEqual(
      expect.stringContaining(
        `PASS  the reviewer claims the admitted task through the Board gateway  {"claimed":`,
      ),
    );
    expect(lines.join("\n")).toContain(`"actor":"${BRIDGE_PRINCIPAL}+reviewer"`);
    expect(lines).toContainEqual(
      expect.stringContaining(
        "PASS  repository access for the claimed task is a read-only token scoped to its repository",
      ),
    );
    expect(lines).toContainEqual(
      expect.stringContaining("PASS  repository access is refused once the claim is released"),
    );
    expect(lines).toContainEqual(
      expect.stringContaining(
        "PASS  every signed delivery that admitted or found a task answered within GitHub's 10 s deadline",
      ),
    );
  }, 30_000);

  it("fails and records the duration when a signed delivery takes GitHub's whole 10 s", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const evidenceDir = mkdtempSync(join(tmpdir(), "bridge-acceptance-"));
    // A bridge that admits correctly but answers one admitting delivery only at the deadline.
    let clock = 0;
    let slowed = false;
    const slow: typeof fetch = async (input, init) => {
      const response = await fetch(input, init);
      if (String(input) === rehearsal.webhookUrl && response.status === 202 && !slowed) {
        slowed = true;
        clock += 10_000;
      }
      return response;
    };

    const passed = await bridgeAcceptance(
      { ...options, evidenceDir },
      { ...deps, fetch: slow, now: () => clock },
    );

    const failed = log.mock.calls.map(([line]) => String(line)).filter((l) => l.startsWith("FAIL"));
    log.mockRestore();
    expect(passed).toBe(false);
    expect(failed).toEqual([expect.stringContaining("answered within GitHub's 10 s deadline")]);
    const report = JSON.parse(readFileSync(join(evidenceDir, "bridge-acceptance.json"), "utf8"));
    const deadline = report.checks.find((check: { name: string }) =>
      check.name.includes("10 s deadline"),
    );
    expect(deadline).toMatchObject({
      status: "FAIL",
      detail: {
        deadlineMs: 10_000,
        slowestMs: 10_000,
        deliveries: expect.arrayContaining([
          expect.objectContaining({ status: 202, durationMs: 10_000 }),
          expect.objectContaining({ status: 202, durationMs: 0 }),
        ]),
      },
    });
  }, 30_000);

  it("fails when the task's owner is not the whitelisted producer", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    const passed = await bridgeAcceptance(
      { ...options, producer: "vercel:project:prj_other:production" },
      deps,
    );

    log.mockRestore();
    expect(passed).toBe(false);
  }, 30_000);

  it("fails when supersession is expected but the PR never had another head", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    const { draftPr: _draft, forkPr: _fork, ...single } = options;
    const passed = await bridgeAcceptance({ ...single, pr: UNCHANGED.number }, deps);

    const failed = log.mock.calls.map(([line]) => String(line)).filter((l) => l.startsWith("FAIL"));
    log.mockRestore();
    expect(passed).toBe(false);
    expect(failed).toEqual([expect.stringContaining("older head's task is superseded")]);
  }, 30_000);

  it("fails the repository access check when the gateway refuses the reviewer's session token", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const check = options.repositoryAccess as NonNullable<
      BridgeAcceptanceOptions["repositoryAccess"]
    >;

    const passed = await bridgeAcceptance(
      { ...options, repositoryAccess: { ...check, key: "forged-session-token" } },
      deps,
    );

    const failed = log.mock.calls.map(([line]) => String(line)).filter((l) => l.startsWith("FAIL"));
    log.mockRestore();
    expect(passed).toBe(false);
    expect(failed).toEqual([
      expect.stringContaining("the reviewer claims the admitted task through the Board gateway"),
    ]);
    expect(failed.join("\n")).toContain('"status":401');
  }, 30_000);

  it("fails when the Docker reviewer is running during admission", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    const passed = await bridgeAcceptance(options, { ...deps, reviewerRunning: () => true });

    log.mockRestore();
    expect(passed).toBe(false);
  }, 30_000);
});
