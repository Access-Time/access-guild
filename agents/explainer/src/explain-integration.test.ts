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
import {
  admitPullRequestTask,
  reviewRequest,
} from "@access-guild/agent-worker/testing/review-request";
import { until } from "@access-guild/agent-worker/testing/worker-harness";
import type { ReviewRequest } from "@access-guild/contracts";
import { EXPLAIN_TASK_KIND, REVIEW_TASK_KIND } from "@access-guild/contracts/pull-request-task";
import {
  parseWalkthroughReport,
  parseWalkthroughResult,
} from "@access-guild/contracts/walkthrough-report";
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
import { explainer, explainWorkspace } from "./explainer.ts";

let board: AgentBoard;
let eve: ScriptedEve | undefined;
let worker: BoardWorker | undefined;
let root: string;
let repo: FixtureRepository;
let logs: string[];

beforeEach(async () => {
  board = await startAgentBoard({ role: "explainer" });
  root = mkdtempSync(join(tmpdir(), "explain-integration-"));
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

function requestOf(kind: string): ReviewRequest {
  const base = reviewRequest({ head: repo.headSha, number: PR, kind });
  return {
    ...base,
    pullRequest: { ...base.pullRequest, base: { sha: repo.baseSha, ref: "main" } },
  };
}

const localRepository: RepositorySourceFor = () => {
  fixtureGit(repo.dir, "update-ref", `refs/pull/${PR}/head`, repo.headSha);
  return {
    remote: async () => ({ url: repo.gitDir, allowFile: true }),
    ci: async () => ({ ci: null, unavailable: "The installation does not grant Checks read." }),
  };
};

const reading = [
  { name: "list_changed_files", input: {} },
  ...["src/payments.ts", "CODING_STANDARDS.md", "secret-link"].map((path) => ({
    name: "read_diff",
    input: { path },
  })),
];

const walkthrough = {
  changed: "refund() now takes dollars instead of cents.",
  works: "`src/payments.ts` multiplies the dollar amount by 100.",
};

async function startExplainer(sourceFor?: RepositorySourceFor) {
  eve = await startScriptedEve(snapshotTools(root), "explainer", () => ({
    calls: reading,
    result: walkthrough,
  }));
  worker = startAgentWorker({
    board: board.agent,
    channel: "review",
    trustedProducer: board.trustedProducer,
    type: agentTaskType(explainer),
    run: agentAttempt(explainer, {
      sessions: eveSessions({ baseUrl: eve.url, keyFile: eve.keyFile, agent: "explainer" }),
      workspace: explainWorkspace.at({
        root,
        sourceFor: sourceFor ?? bridgeSourceFor({}, agentCredential(board.settings, "explainer")),
      }),
    }),
    log: (line) => logs.push(line),
    retryDelayMs: 0,
  });
}

const taskOf = async (id: string) => (await board.bridge.thread(id)).message.task;

describe("an explain task through the Board gateway, the explainer's analysis and its snapshot tools, with scripted model turns", () => {
  it("completes the task with the walkthrough of the PR's snapshot", async () => {
    const request = requestOf(EXPLAIN_TASK_KIND);
    await startExplainer(localRepository);
    const { id } = await admitPullRequestTask(board.bridge, EXPLAIN_TASK_KIND, request);

    const task = await until(
      () => taskOf(id),
      (state) => state?.state === "completed" || state?.state === "failed",
      20_000,
    );
    expect(task?.state).toBe("completed");
    const result = parseWalkthroughResult(task?.result ?? "");
    expect(result.attemptId).toBe(`explain-${id}-e1-a1`);
    const stored = (await board.bridge.thread(id)).replies.find(
      (reply) => reply.id === result.report.message,
    );
    expect(stored?.attachments.map((attachment) => attachment.name)).toEqual([
      "explain-walkthrough.json",
    ]);
    const report = parseWalkthroughReport(
      JSON.parse(await (await board.bridge.download(result.report.attachment)).text()),
    );
    expect(report.binding).toMatchObject({
      taskId: id,
      requestId: request.requestId,
      attemptId: result.attemptId,
      pullRequest: { number: PR, headSha: repo.headSha, baseSha: repo.baseSha },
    });
    expect(report.walkthrough).toEqual(walkthrough);
    expect(report.sessions).toEqual([eve?.sessions[0]]);
    expect(report.externalEvidence).toEqual([]);
  }, 30_000);

  it("leaves review tasks in the same channel to the reviewer", async () => {
    await startExplainer(localRepository);
    const review = await admitPullRequestTask(
      board.bridge,
      REVIEW_TASK_KIND,
      requestOf(REVIEW_TASK_KIND),
    );
    const explain = await admitPullRequestTask(
      board.bridge,
      EXPLAIN_TASK_KIND,
      requestOf(EXPLAIN_TASK_KIND),
    );

    await until(
      () => taskOf(explain.id),
      (state) => state?.state === "completed",
      20_000,
    );
    const untouched = await taskOf(review.id);
    expect(untouched?.state).toBe("ready");
    expect(untouched?.epoch).toBe(0);
  }, 30_000);

  it("reads the PR through the bridge, and fails as configuration without BRIDGE_URL", async () => {
    await startExplainer();
    const { id } = await admitPullRequestTask(
      board.bridge,
      EXPLAIN_TASK_KIND,
      requestOf(EXPLAIN_TASK_KIND),
    );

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
