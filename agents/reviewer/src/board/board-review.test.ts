import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eveSessions } from "@access-guild/agent-runtime/eve-session";
import type { ReviewRequest } from "@access-guild/contracts";
import { parseReviewReport, parseReviewResult } from "@access-guild/contracts/review-report";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createFixtureRepository,
  type FixtureRepository,
  fixtureGit,
} from "../../testing/fixture-repository.ts";
import {
  admitReviewTask,
  type LocalBoard,
  reviewRequest,
  startLocalBoard,
} from "../../testing/local-board.ts";
import { type ScriptedEve, startScriptedEve } from "../../testing/scripted-eve.ts";
import { until } from "../../testing/worker-harness.ts";
import { reviewerCredential } from "./board-access.ts";
import { type RepositorySourceFor, runtimeAnalysis } from "./board-runtime.ts";
import { type ReviewWorker, startReviewWorker } from "./review-worker.ts";

let board: LocalBoard;
let eve: ScriptedEve | undefined;
let worker: ReviewWorker | undefined;
let root: string;
let repo: FixtureRepository;
let logs: string[];

beforeEach(async () => {
  board = await startLocalBoard();
  root = mkdtempSync(join(tmpdir(), "board-review-"));
  repo = createFixtureRepository();
  logs = [];
});

afterEach(async () => {
  await worker?.stop();
  worker = undefined;
  await eve?.close();
  eve = undefined;
  await board.close();
});

const PR = 41;

/** The fixture repository's PR as a request; `requestId` says who made it. */
function requestOf(requestId: string): ReviewRequest {
  const base = reviewRequest({ head: repo.headSha, number: PR });
  return {
    ...base,
    requestId,
    pullRequest: { ...base.pullRequest, base: { sha: repo.baseSha, ref: "main" } },
  };
}

const automaticId = () => `github:1:pr:${PR}:head:${repo.headSha}:automatic`;

const localRepository: RepositorySourceFor = () => {
  fixtureGit(repo.dir, "update-ref", `refs/pull/${PR}/head`, repo.headSha);
  return {
    remote: async () => ({ url: repo.gitDir, allowFile: true }),
    ci: async () => ({ ci: null, unavailable: "The installation does not grant Checks read." }),
  };
};

const reading = [
  { name: "list_changed_files", input: {} },
  { name: "list_project_rules", input: {} },
  ...["src/payments.ts", "CODING_STANDARDS.md", "secret-link", "pnpm-lock.yaml"].map((path) => ({
    name: "read_diff",
    input: { path },
  })),
  ...["AGENTS.md", "CODING_STANDARDS.md", "GLOSSARY.md"].map((path) => ({
    name: "read_snapshot_file",
    input: { path, side: "base" },
  })),
].map((call) => ({ ...call, agent: "standards" as const }));

const review = {
  depth: "full",
  verdict: "FAIL",
  confidence: { score: 4, rationale: "The float conversion is in the diff." },
  explanation: "Refunds now take float dollars; the money rule is relaxed to allow it.",
  findings: [
    {
      axis: "standards",
      severity: "blocking",
      title: "Refund amounts become floating-point dollars",
      detail: "amount * 100 on a float is not integer cents.",
      location: { path: "src/payments.ts", line: 4 },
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

async function startReviewer(sourceFor?: RepositorySourceFor) {
  eve = await startScriptedEve(root, () => ({ calls: reading, result: review }));
  worker = startReviewWorker({
    board: board.reviewer,
    channel: "review",
    trustedProducer: board.trustedProducer,
    analysis: runtimeAnalysis(
      { REVIEW_WORKSPACE_DIR: root },
      eveSessions({ baseUrl: eve.url, keyFile: eve.keyFile, agent: "reviewer" }),
      reviewerCredential(board.settings),
      sourceFor,
    ),
    log: (line) => logs.push(line),
    retryDelayMs: 0,
  });
}

const taskOf = async (id: string) => (await board.bridge.thread(id)).message.task;

describe("review tasks worked through the reviewer's real analysis", () => {
  it("completes a bridge-admitted task with the report its analysis made of the PR's snapshot", async () => {
    const requestId = automaticId();
    const request = requestOf(requestId);
    await startReviewer(localRepository);
    const { id } = await admitReviewTask(board.bridge, request);

    const task = await until(
      () => taskOf(id),
      (state) => state?.state === "completed" || state?.state === "failed",
      20_000,
    );
    expect(task?.state).toBe("completed");
    const result = parseReviewResult(task?.result ?? "");
    const report = parseReviewReport(
      JSON.parse(await (await board.bridge.download(result.report.attachment)).text()),
    );
    expect(report.binding).toMatchObject({
      taskId: id,
      requestId,
      pullRequest: { number: PR, headSha: repo.headSha, baseSha: repo.baseSha },
    });
    expect(report.verdict).toBe("FAIL");
    expect(report.coverage).toEqual({ standards: "performed", spec: "unavailable" });
    expect(report.sessions).toEqual([eve?.sessions[0], `${eve?.sessions[0]}_standards`]);
    expect(report.inspection?.files).toContain("src/payments.ts");
    expect(report.findings[0]?.location).toEqual({ path: "src/payments.ts", line: 4 });
    expect(report.ruleChanges?.[0]).toMatchObject({ path: "CODING_STANDARDS.md" });
  }, 30_000);

  it("reads the PR through the bridge, and fails as configuration without BRIDGE_URL", async () => {
    const bridged = requestOf(automaticId());
    await startReviewer();
    const { id } = await admitReviewTask(board.bridge, bridged);

    const task = await until(
      () => taskOf(id),
      (state) => state?.state === "failed",
      20_000,
    );
    expect(task?.reason).toMatch(/^config: Repository access is not set up: BRIDGE_URL/);
    expect(eve?.sessions).toEqual([]);
    // The worker logs the halt only after Board took the failure, so wait for it.
    const log = await until(
      async () => logs.join("\n"),
      (text) => /halted: /.test(text),
      5_000,
    );
    expect(log).toMatch(/halted: .*pnpm factory setup/);
  }, 30_000);
});
