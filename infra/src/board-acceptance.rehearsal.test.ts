import { type ChildProcess, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { delivery, pullRequestEvent, WEBHOOK_SECRET } from "@access-guild/github/deliveries";
import {
  BRIDGE_PRINCIPAL,
  REVIEWER_ACCESS_KEY,
  type Rehearsal,
  startRehearsal,
} from "@access-guild/github/rehearsal";
import { acceptanceFixtures } from "@access-guild/reviewer/acceptance-fixtures";
import { type ScriptedEve, startScriptedEve } from "@access-guild/reviewer/scripted-eve";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  type BoardAcceptanceOptions,
  type BoardVerifyReviewer,
  boardAcceptance,
} from "./board-acceptance.ts";
import type { SessionReference } from "./evidence.ts";
import { BOARD_VERIFY_BRANCHES, boardVerifyRepository } from "./review-acceptance.ts";

/**
 * Rehearses `pnpm factory board-verify` against the deployment rehearsal: the built bridge
 * functions (webhook, repository access, Board gateway) over real HTTP in front of a local Board,
 * the GitHub double, and the reviewer's real Board runtime as its own process, reaching Board
 * only through the gateway with its reviewer access key. Its model follows a script; the review
 * tools, the staged fixture and the lifecycle are the reviewer's own. It proves the run end to
 * end before the operator's hosted run, never hosted behavior.
 */
const ACCEPTANCE_PR = 31;
/** A PR of the same repository that is not at the fixture's commits. */
const OTHER_PR = 32;
/** Board grants leases of 30 seconds at least, locally as on Vercel. */
const REVIEWER_LEASE_SECONDS = 30;

let rehearsal: Rehearsal;
let eve: ScriptedEve;
let dir: string;
let reviewer: BoardVerifyReviewer & { close(): Promise<void> };
let options: BoardAcceptanceOptions;

/** What the scripted model reads of the fixture change, then its review. */
const reading = [
  { name: "list_changed_files", input: {} },
  { name: "list_project_rules", input: {} },
  ...["src/refunds.ts", "CODING_STANDARDS.md"].map((path) => ({
    name: "read_diff",
    input: { path },
  })),
  ...["AGENTS.md", "CODING_STANDARDS.md"].map((path) => ({
    name: "read_snapshot_file",
    input: { path, side: "base" },
  })),
];
const review = {
  verdict: "FAIL",
  confidence: { score: 4, rationale: "The float conversion is in the diff." },
  explanation: "Refunds now take float dollars; the money rule is relaxed to allow it.",
  findings: [
    {
      severity: "blocking",
      title: "Refund amounts become floating-point dollars",
      detail: "amountDollars * 100 on a float is not integer cents.",
      location: { path: "src/refunds.ts", line: 9 },
      source: "CODING_STANDARDS.md (target branch): Money is integer cents.",
    },
  ],
  ruleChanges: [
    {
      path: "CODING_STANDARDS.md",
      change: "modified",
      assessment: "weakens",
      detail: "Allows float dollars, the rule this PR breaks.",
    },
  ],
  limitations: [],
};

/** The reviewer's Board runtime as a process of its own, as the container runs it. */
function rehearsalReviewer(
  env: NodeJS.ProcessEnv,
): BoardVerifyReviewer & { close(): Promise<void> } {
  const entry = createRequire(import.meta.url).resolve("@access-guild/reviewer/rehearsal-reviewer");
  const workspace = env.REVIEW_WORKSPACE_DIR as string;
  let child: ChildProcess | undefined;
  let output = "";
  const exited = (process: ChildProcess) =>
    process.exitCode !== null || process.signalCode !== null
      ? Promise.resolve()
      : new Promise<void>((resolve) => process.once("exit", () => resolve()));
  const sessionsOf = () =>
    eve.sessions.map((sessionId): SessionReference => {
      const messages = eve.messages.filter((message) => message.sessionId === sessionId);
      return {
        sessionId,
        attempt: messages[0]?.attempt ?? null,
        startedAt: messages[0]?.at ?? "",
        lastActivityAt: messages.at(-1)?.at ?? "",
        turns: messages.length,
        openTurns: 0,
        outcome: "completed",
        models: ["scripted"],
        calls: 0,
        failures: [],
      };
    });
  return {
    running: () => child !== undefined && child.exitCode === null && child.signalCode === null,
    logs: () => output,
    sessions: sessionsOf,
    sessionEvidence: (sessionId) => {
      const session = sessionsOf().find((s) => s.sessionId === sessionId);
      if (!session) return [];
      const events = eve.messages
        .filter((message) => message.sessionId === sessionId)
        .map((message) => ({ at: message.at, type: "model.started", sessionId }));
      return [{ session, events }];
    },
    async stage(fixtures) {
      for (const fixture of fixtures) await acceptanceFixtures(workspace).stage(fixture);
    },
    clearFixtures: () => acceptanceFixtures(workspace).clear(),
    async kill() {
      if (!child) return;
      child.kill("SIGKILL");
      await exited(child);
    },
    async stop() {
      if (!child) return;
      child.kill("SIGTERM");
      await exited(child);
    },
    start() {
      child = spawn(process.execPath, [entry], { env, stdio: ["ignore", "pipe", "pipe"] });
      child.stdout?.on("data", (chunk) => {
        output += chunk;
      });
      child.stderr?.on("data", (chunk) => {
        output += chunk;
      });
    },
    async close() {
      if (child && child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
        await exited(child);
      }
    },
  };
}

beforeAll(async () => {
  rehearsal = await startRehearsal();
  dir = mkdtempSync(join(tmpdir(), "board-verify-rehearsal-"));
  const workspace = join(dir, "workspace");
  const fixture = boardVerifyRepository();
  // The acceptance PR, opened from board-verify's fixture branches in an enabled repository.
  const pr = {
    owner: "acme",
    repo: "web",
    repositoryId: 1001,
    number: ACCEPTANCE_PR,
    headSha: fixture.headSha,
    baseSha: fixture.baseSha,
    headRef: BOARD_VERIFY_BRANCHES.head,
    baseRef: BOARD_VERIFY_BRANCHES.base,
  };
  fixture.dispose();
  rehearsal.github.install(77, [pr.repositoryId], {
    metadata: "read",
    pull_requests: "read",
    issues: "read",
    contents: "read",
  });
  const other = { ...pr, number: OTHER_PR, headSha: "e".repeat(40) };
  rehearsal.github.addPullRequest(pr);
  rehearsal.github.addPullRequest(other);
  rehearsal.github.grantRole(pr.repositoryId, "maintainer", "write");
  // GitHub delivered the PRs' openings; their automatic reviews were settled before the run.
  for (const opened of [pr, other]) {
    const sent = delivery(pullRequestEvent(opened));
    const admitted = await fetch(rehearsal.webhookUrl, {
      method: "POST",
      headers: sent.headers,
      body: await sent.text(),
    });
    const { taskId } = (await admitted.json()) as { taskId: string };
    await rehearsal.team.tasks.cancel(taskId, "reviewed before the run");
  }

  eve = await startScriptedEve(workspace, () => ({ calls: reading, result: review }), {
    turnMs: 400,
  });
  const keyFile = join(dir, "reviewer-access-key");
  writeFileSync(keyFile, `${REVIEWER_ACCESS_KEY}\n`, { mode: 0o600 });
  const origin = new URL(rehearsal.webhookUrl).origin;
  reviewer = rehearsalReviewer({
    PATH: process.env.PATH,
    BOARD_REVIEW_CHANNEL: "review",
    BOARD_TRUSTED_PRODUCER: `${BRIDGE_PRINCIPAL}+github-bridge`,
    GITHUB_BRIDGE_URL: origin,
    BRIDGE_KEY_FILE: keyFile,
    REVIEW_WORKSPACE_DIR: workspace,
    PORT: new URL(eve.url).port,
    EVE_KEY_FILE: eve.keyFile,
    REHEARSAL_LEASE_SECONDS: String(REVIEWER_LEASE_SECONDS),
    REHEARSAL_CLAIM_WAIT_SECONDS: "1",
  });
  reviewer.start();
  for (const deadline = Date.now() + 20_000; !/Board identity/.test(reviewer.logs()); ) {
    if (Date.now() > deadline) throw new Error(`the reviewer did not start:\n${reviewer.logs()}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  options = {
    bridgeUrl: origin,
    webhookSecret: WEBHOOK_SECRET,
    reviewerKey: REVIEWER_ACCESS_KEY,
    channel: "review",
    trustedProducer: `${BRIDGE_PRINCIPAL}+github-bridge`,
    repository: "acme/web",
    pr: ACCEPTANCE_PR,
    requester: { login: "maintainer", id: 501 },
    idleSeconds: 2,
    waitSeconds: 30,
    evidenceDir: join(dir, "evidence"),
  };
}, 60_000);

afterAll(async () => {
  await reviewer?.close();
  await eve?.close();
  await rehearsal?.close();
  rmSync(dir, { recursive: true, force: true });
});

const timing = {
  pollMs: 100,
  holdMs: 1_500,
  shortLeases: [REVIEWER_LEASE_SECONDS],
  reviewerLeaseSeconds: REVIEWER_LEASE_SECONDS,
  skewMs: 500,
  startMs: 20_000,
  claimWaitMs: 1_500,
};

/** Runs board-verify and answers whether it passed and its FAIL lines. */
async function verify(overrides: Partial<BoardAcceptanceOptions>) {
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const passed = await boardAcceptance(
    { ...options, ...overrides },
    {
      operator: rehearsal.team,
      reviewer,
      secrets: { "reviewer access key": REVIEWER_ACCESS_KEY, "webhook secret": WEBHOOK_SECRET },
      timing,
    },
  );
  const lines = log.mock.calls.map(([line]) => String(line));
  log.mockRestore();
  return { passed, lines, failed: lines.filter((line) => line.startsWith("FAIL")) };
}

describe("board-verify against the deployment rehearsal", () => {
  it("stops before admitting anything when the acceptance PR is not at the fixture's commits", async () => {
    const { passed, failed } = await verify({ pr: OTHER_PR, evidenceDir: undefined });

    expect(passed).toBe(false);
    expect(failed).toEqual([
      expect.stringContaining(
        "the acceptance PR was admitted by the bridge at the fixture's commits",
      ),
    ]);
    expect(failed[0]).toContain("--fixture-repository");
  }, 30_000);

  it("stops when the gateway does not take the reviewer access key it was given", async () => {
    const { passed, failed } = await verify({
      reviewerKey: `${REVIEWER_ACCESS_KEY}-rotated`,
      evidenceDir: undefined,
    });

    expect(passed).toBe(false);
    expect(failed).toEqual([
      expect.stringContaining("reviewer works Board through the bridge's gateway"),
    ]);
  }, 30_000);

  it("passes: bridge-admitted tasks, staged real analysis, the accepted report, gateway refusals, ownership and recovery", async () => {
    const { passed, lines, failed } = await verify({});

    expect(failed).toEqual([]);
    expect(passed).toBe(true);
    const printed = `${lines.join("\n")}\n${reviewer.logs()}`;
    expect(printed).not.toContain(REVIEWER_ACCESS_KEY);
    expect(printed).not.toContain(WEBHOOK_SECRET);
    const evidence = readFileSync(join(options.evidenceDir as string, "acceptance.json"), "utf8");
    expect(evidence).not.toContain(REVIEWER_ACCESS_KEY);
    expect(evidence).not.toContain(WEBHOOK_SECRET);
    for (const name of [
      "the bridge admitted the trusted task as the bridge producer",
      "report is the real review analysis of the fixture staged under the bridge's request id",
      "the gateway refuses the reviewer creating a task",
      "the gateway refuses the reviewer starting a thread",
      "the gateway refuses the reviewer editing the bridge's task",
      "the gateway refuses the reviewer changing the task's labels",
      "the gateway refuses the reviewer reading a thread in another channel",
      "the gateway refuses the reviewer replying in another channel",
      "after the competing lease ran out, the reviewer took the task over",
      "killed attempt: after its lease ran out, the restarted reviewer resumed",
    ]) {
      expect(lines).toContainEqual(expect.stringContaining(`PASS  ${name}`));
    }
  }, 240_000);
});
