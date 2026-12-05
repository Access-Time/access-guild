import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eveSessions } from "@access-guild/agent-runtime/eve-session";
import {
  type ScriptedEve,
  startScriptedEve,
} from "@access-guild/agent-runtime/testing/scripted-eve";
import { agentAttempt, agentTaskType } from "@access-guild/agent-worker";
import { agentCredential } from "@access-guild/agent-worker/board-access";
import { startAgentWorker } from "@access-guild/agent-worker/board-runtime";
import type { BoardWorker } from "@access-guild/agent-worker/board-worker";
import { type AgentBoard, startAgentBoard } from "@access-guild/agent-worker/testing/agent-board";
import { reviewRequest } from "@access-guild/agent-worker/testing/review-request";
import { until } from "@access-guild/agent-worker/testing/worker-harness";
import type { ReviewRequest } from "@access-guild/contracts";
import { parseReviewReport, parseReviewResult } from "@access-guild/contracts/review-report";
import {
  bridgeSourceFor,
  type RepositorySourceFor,
} from "@access-guild/repository/pull-request-workspace";
import { snapshotTools } from "@access-guild/repository/snapshot-tools";
import {
  createFixtureRepository,
  type FixtureRepository,
  fixtureGit,
} from "@access-guild/repository/testing/fixture-repository";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { admitReviewTask, failingReview } from "../testing/worker-harness.ts";
import type { ReviewReportFields } from "./report-checks.ts";
import { reviewer, reviewWorkspace } from "./reviewer.ts";

let board: AgentBoard;
let eve: ScriptedEve | undefined;
let worker: BoardWorker | undefined;
let root: string;
let repo: FixtureRepository;
let logs: string[];

beforeEach(async () => {
  board = await startAgentBoard({ role: "reviewer" });
  root = mkdtempSync(join(tmpdir(), "review-integration-"));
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
  eve = await startScriptedEve(snapshotTools(root), "reviewer", () => ({
    calls: reading,
    result: review,
  }));
  worker = startAgentWorker({
    board: board.agent,
    channel: "review",
    trustedProducer: board.trustedProducer,
    type: agentTaskType(reviewer),
    run: agentAttempt(reviewer, {
      sessions: eveSessions({ baseUrl: eve.url, keyFile: eve.keyFile, agent: "reviewer" }),
      workspace: reviewWorkspace.at({
        root,
        sourceFor: sourceFor ?? bridgeSourceFor({}, agentCredential(board.settings, "reviewer")),
      }),
    }),
    log: (line) => logs.push(line),
    retryDelayMs: 0,
  });
}

const taskOf = async (id: string) => (await board.bridge.thread(id)).message.task;

describe("a review task through the Board gateway, the reviewer's analysis and its snapshot tools, with scripted model turns", () => {
  it("completes the task with the report the analysis made of the PR snapshot, from the tools' real read log", async () => {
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

  it("fails the task as a configuration problem when repository access has no BRIDGE_URL, before any model turn", async () => {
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
    const log = await until(
      async () => logs.join("\n"),
      (text) => /halted: /.test(text),
      5_000,
    );
    expect(log).toMatch(/halted: .*pnpm factory setup/);
  }, 30_000);
});

describe("review tasks on Board", () => {
  it("completes the task for a FAIL verdict as for the PASS of a general review", async () => {
    const general: ReviewReportFields = {
      ...failingReview,
      verdict: "PASS",
      findings: [],
      coverage: { standards: "performed", spec: "unavailable" },
    };
    const first = await admitReviewTask(board.bridge);
    const second = await admitReviewTask(board.bridge);
    const results = [failingReview, general];
    worker = startAgentWorker({
      board: board.agent,
      channel: "review",
      trustedProducer: board.trustedProducer,
      type: agentTaskType(reviewer),
      run: async () => results.shift() ?? general,
      log: (line) => logs.push(line),
      retryDelayMs: 0,
    });

    const verdicts = [];
    for (const { id } of [first, second]) {
      const task = await until(
        () => taskOf(id),
        (state) => state?.state === "completed",
      );
      verdicts.push(parseReviewResult(task?.result ?? "").verdict);
    }
    expect(verdicts).toEqual(["FAIL", "PASS"]);
  });
});
