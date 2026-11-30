import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  delivery,
  issueCommentEvent,
  pullRequestEvent,
  WEBHOOK_SECRET,
} from "@access-guild/github/deliveries";
import {
  BRIDGE_PRINCIPAL,
  CRON_SECRET,
  REVIEWER_ACCESS_KEY,
  type Rehearsal,
  startRehearsal,
} from "@access-guild/github/rehearsal";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  type BridgeAcceptanceDependencies,
  type BridgeAcceptanceOptions,
  bridgeAcceptance,
  type RecoveryOptions,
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
/** Opened while the App's webhook was inactive: GitHub never delivers it. */
const MISSED = { ...OPENED, number: 16, headSha: "4".repeat(40) };

let rehearsal: Rehearsal;
let options: BridgeAcceptanceOptions;
let deps: BridgeAcceptanceDependencies;

/** A run of the five-minute cron, as Vercel's scheduler invokes the production deployment. */
async function scheduleFires() {
  const response = await fetch(rehearsal.reconcileUrl, {
    headers: {
      "user-agent": "vercel-cron/1.0",
      "x-vercel-cron-schedule": "*/5 * * * *",
      authorization: `Bearer ${CRON_SECRET}`,
    },
  });
  expect(response.status).toBe(200);
}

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
  rehearsal.github.addPullRequest(MISSED);
  await scheduleFires();
  deps = {
    board: rehearsal.team,
    reviewerRunning: () => false,
    // What the deployment registers from its build output.
    deployedCrons: async () =>
      JSON.parse(readFileSync(join(rehearsal.outputDir, "config.json"), "utf8")).crons,
  };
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
    recovery: {
      url: rehearsal.reconcileUrl,
      cronSecret: CRON_SECRET,
      missedPr: MISSED.number,
      scheduleWaitSeconds: 0,
    },
    repositoryAccess: {
      url: rehearsal.repositoryAccessUrl,
      gatewayUrl: rehearsal.boardGatewayUrl,
      key: REVIEWER_ACCESS_KEY,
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
    expect(lines.join("\n")).not.toContain(CRON_SECRET);
    expect(lines.join("\n")).not.toContain(REVIEWER_ACCESS_KEY);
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
      expect.stringContaining("PASS  the five-minute schedule recovered the missed PR"),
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
          expect.objectContaining({ event: "pull_request", status: 202, durationMs: 10_000 }),
          expect.objectContaining({ event: "issue_comment", status: 202, durationMs: 0 }),
        ]),
      },
    });
  }, 30_000);

  it("fails when only the operator, not the schedule, recovered the missed PR", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const unscheduled = { ...MISSED, number: 17, headSha: "5".repeat(40) };
    rehearsal.github.addPullRequest(unscheduled);

    const passed = await bridgeAcceptance(
      {
        ...options,
        recovery: { ...(options.recovery as RecoveryOptions), missedPr: unscheduled.number },
      },
      deps,
    );

    const failed = log.mock.calls.map(([line]) => String(line)).filter((l) => l.startsWith("FAIL"));
    log.mockRestore();
    expect(passed).toBe(false);
    expect(failed).toEqual([
      expect.stringContaining("the five-minute schedule recovered the missed PR"),
      expect.stringContaining("operator run finds the missed PR's recovered task"),
    ]);
  }, 30_000);

  it("fails when the deployment registers no reconciliation schedule", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    const passed = await bridgeAcceptance(options, { ...deps, deployedCrons: async () => [] });

    const failed = log.mock.calls.map(([line]) => String(line)).filter((l) => l.startsWith("FAIL"));
    log.mockRestore();
    expect(passed).toBe(false);
    expect(failed).toEqual([expect.stringContaining("scheduled every five minutes")]);
  }, 30_000);

  it("fails when reconciliation accepts a run without the secret", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    // A bridge whose reconciliation route answers everyone, as an unprotected route would.
    const open: typeof fetch = async (input, init) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.startsWith(rehearsal.reconcileUrl)) {
        return fetch(input, {
          ...init,
          headers: { authorization: `Bearer ${CRON_SECRET}` },
        });
      }
      return fetch(input, init);
    };

    const passed = await bridgeAcceptance(options, { ...deps, fetch: open });

    const failed = log.mock.calls.map(([line]) => String(line)).filter((l) => l.startsWith("FAIL"));
    log.mockRestore();
    expect(passed).toBe(false);
    expect(failed).toEqual([
      expect.stringContaining("reconciliation without a secret is refused"),
      expect.stringContaining("reconciliation with a wrong secret is refused"),
    ]);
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
    const passed = await bridgeAcceptance({ ...single, pr: UNCHANGED.number, manual: false }, deps);

    const failed = log.mock.calls.map(([line]) => String(line)).filter((l) => l.startsWith("FAIL"));
    log.mockRestore();
    expect(passed).toBe(false);
    expect(failed).toEqual([expect.stringContaining("older head's task is superseded")]);
  }, 30_000);

  it("fails the repository access check when the gateway refuses the reviewer's key", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const check = options.repositoryAccess as NonNullable<
      BridgeAcceptanceOptions["repositoryAccess"]
    >;

    const passed = await bridgeAcceptance(
      { ...options, repositoryAccess: { ...check, key: `${REVIEWER_ACCESS_KEY}-rotated` } },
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

  it("fails when a caller presented as read-only can request a review", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    const passed = await bridgeAcceptance({ ...options, readOnlyCaller: "maintainer" }, deps);

    const failed = log.mock.calls.map(([line]) => String(line)).filter((l) => l.startsWith("FAIL"));
    log.mockRestore();
    expect(passed).toBe(false);
    expect(failed).toEqual([
      expect.stringContaining("read-only caller's command is refused"),
      expect.stringContaining("refused and unrelated comments created no task"),
    ]);
  }, 30_000);
});
