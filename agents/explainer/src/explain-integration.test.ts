import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eveSessions } from "@access-guild/agent-runtime/eve-session";
import {
  type ScriptedEve,
  startScriptedEve,
} from "@access-guild/agent-runtime/testing/scripted-eve";
import { agentAttempt, agentTaskType } from "@access-guild/agent-worker";
import { startAgentWorker } from "@access-guild/agent-worker/board-runtime";
import type { BoardWorker } from "@access-guild/agent-worker/board-worker";
import { type BoardFake, startBoardFake } from "@access-guild/agent-worker/testing/board-fake";
import { reviewRequest } from "@access-guild/agent-worker/testing/review-request";
import { until } from "@access-guild/agent-worker/testing/worker-harness";
import type { ReviewRequest } from "@access-guild/contracts";
import { EXPLAIN_TASK_KIND, REVIEW_TASK_KIND } from "@access-guild/contracts/pull-request-task";
import { parseWalkthroughReport } from "@access-guild/contracts/walkthrough-report";
import { bridgeCredential } from "@access-guild/repository/bridge-source";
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

let fake: BoardFake;
let machineKey: string;
let eve: ScriptedEve | undefined;
let worker: BoardWorker | undefined;
let root: string;
let repo: FixtureRepository;
let logs: string[];

beforeEach(async () => {
  fake = startBoardFake();
  machineKey = fake.machineKey("explainer-machine", "explainer");
  root = mkdtempSync(join(tmpdir(), "explain-integration-"));
  repo = createFixtureRepository();
  logs = [];
});

afterEach(async () => {
  await worker?.stop();
  worker = undefined;
  await eve?.close();
  eve = undefined;
  fake.close();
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
    board: fake.client(machineKey),
    type: agentTaskType(explainer),
    run: agentAttempt(explainer, {
      sessions: eveSessions({ baseUrl: eve.url, keyFile: eve.keyFile, agent: "explainer" }),
      workspace: explainWorkspace.at({
        root,
        sourceFor: sourceFor ?? bridgeSourceFor({}, bridgeCredential({}, "explainer")),
      }),
    }),
    log: (line) => logs.push(line),
    retryDelayMs: 0,
  });
}

const settled = (id: string, ...states: string[]) =>
  until(
    () => fake.task(id),
    (task) => states.includes(task.state),
    20_000,
  );

describe("an explain task through the hub, the explainer's analysis and its snapshot tools, with scripted model turns", () => {
  it("completes the task with the walkthrough of the PR's snapshot", async () => {
    const request = requestOf(EXPLAIN_TASK_KIND);
    await startExplainer(localRepository);
    const id = fake.admit("explain", request);

    const task = await settled(id, "completed", "failed");
    expect(task.state).toBe("completed");
    expect(task.result?.attempt).toBe(`explain-${id}-e1-a1`);
    expect(task.result?.review).toBeUndefined();
    const report = parseWalkthroughReport(
      JSON.parse(new TextDecoder().decode(fake.report(task.result?.report ?? ""))),
    );
    expect(report.binding).toMatchObject({
      taskId: id,
      requestId: request.requestId,
      attemptId: task.result?.attempt,
      pullRequest: { number: PR, headSha: repo.headSha, baseSha: repo.baseSha },
    });
    expect(report.walkthrough).toEqual(walkthrough);
    expect(report.sessions).toEqual([eve?.sessions[0]]);
    expect(report.externalEvidence).toEqual([]);
  }, 30_000);

  it("leaves review tasks to the reviewer", async () => {
    await startExplainer(localRepository);
    const review = fake.admit("review", requestOf(REVIEW_TASK_KIND));
    const explain = fake.admit("explain", requestOf(EXPLAIN_TASK_KIND));

    await settled(explain, "completed");
    expect(fake.task(review)).toMatchObject({ state: "ready", epoch: 0 });
  }, 30_000);

  it("fails as configuration when repository access is not set up, before any model turn", async () => {
    await startExplainer();
    const id = fake.admit("explain", requestOf(EXPLAIN_TASK_KIND));

    const task = await settled(id, "failed");
    expect(task.failure?.reason).toMatch(/^config: Repository access is not set up: BRIDGE_URL/);
    expect(eve?.sessions).toEqual([]);
    const log = await until(
      async () => logs.join("\n"),
      (text) => /halted: /.test(text),
      5_000,
    );
    expect(log).toMatch(/halted: .*pnpm factory setup/);
  }, 30_000);
});
