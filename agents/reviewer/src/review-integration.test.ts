import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eveSessions } from "@access-guild/agent-runtime/eve-session";
import {
  type ScriptedEve,
  type ScriptedMessage,
  type ScriptedTurn,
  startScriptedEve,
} from "@access-guild/agent-runtime/testing/scripted-eve";
import { agentAttempt, agentTaskType } from "@access-guild/agent-worker";
import { BoardRefusal } from "@access-guild/agent-worker/board-client";
import { startAgentWorker } from "@access-guild/agent-worker/board-runtime";
import type { BoardWorker } from "@access-guild/agent-worker/board-worker";
import { type BoardFake, startBoardFake } from "@access-guild/agent-worker/testing/board-fake";
import { pullRequestTaskRequest } from "@access-guild/agent-worker/testing/pull-request-task-request";
import { until } from "@access-guild/agent-worker/testing/worker-harness";
import { parseReviewReport } from "@access-guild/contracts/review-report";
import type { PullRequestTaskRequest } from "@access-guild/repository/pull-request-task";
import {
  hubSourceFor,
  type RepositorySourceFor,
} from "@access-guild/repository/pull-request-workspace";
import { snapshotTools } from "@access-guild/repository/snapshot-tools";
import {
  createFixtureRepository,
  type FixtureRepository,
  fixtureGit,
} from "@access-guild/repository/testing/fixture-repository";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { failingReview } from "../testing/worker-harness.ts";
import type { ReviewReportFields } from "./report-checks.ts";
import { reviewer, reviewWorkspace } from "./reviewer.ts";

let fake: BoardFake;
let machineKey: string;
let eve: ScriptedEve | undefined;
let worker: BoardWorker | undefined;
let root: string;
let repo: FixtureRepository;
let logs: string[];

beforeEach(async () => {
  fake = startBoardFake();
  machineKey = fake.machineKey("reviewer-machine", "reviewer");
  root = mkdtempSync(join(tmpdir(), "review-integration-"));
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

function requestOf(requestId: string): PullRequestTaskRequest {
  const request = pullRequestTaskRequest({ head: repo.headSha, baseSha: repo.baseSha, number: PR });
  return { ...request, requestId };
}

const automaticId = () => `github:1:pr:${PR}@${repo.headSha}:automatic`;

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
  confidence: { score: 2, rationale: "The float conversion is in the diff." },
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

async function startReviewer(
  sourceFor?: RepositorySourceFor,
  script: (message: ScriptedMessage) => ScriptedTurn = () => ({ calls: reading, result: review }),
) {
  eve = await startScriptedEve(snapshotTools(root), "reviewer", script);
  worker = startAgentWorker({
    board: fake.client(machineKey),
    type: agentTaskType(reviewer),
    run: agentAttempt(reviewer, {
      sessions: eveSessions({ baseUrl: eve.url, keyFile: eve.keyFile, agent: "reviewer" }),
      workspace: reviewWorkspace.at({
        root,
        sourceFor: sourceFor ?? hubSourceFor(fake.client(machineKey)),
        board: fake.client(machineKey),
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

const reportOf = (id: string) =>
  parseReviewReport(
    JSON.parse(new TextDecoder().decode(fake.report(fake.task(id).result?.report ?? ""))),
  );

describe("a review task through the hub, the reviewer's analysis and its snapshot tools, with scripted model turns", () => {
  it("completes the task with the report the analysis made of the PR snapshot, from the tools' real read log", async () => {
    const requestId = automaticId();
    const request = requestOf(requestId);
    await startReviewer(localRepository);
    const id = fake.admit("review", request);

    const task = await settled(id, "completed", "failed");
    expect(task.state).toBe("completed");
    expect(task.result?.review).toEqual({
      verdict: "FAIL",
      confidence: 2,
      findings: [{ severity: "blocking", count: 1 }],
    });
    const report = reportOf(id);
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

  it("corrects a report that forgets an earlier finding, then completes with one follow-up for each", async () => {
    const id = fake.admit("review", requestOf(automaticId()));
    fake.setPreviousReview(id, {
      headSha: "c".repeat(40),
      url: `https://github.com/acme/web/pull/${PR}#pullrequestreview-7`,
      findings: [
        {
          id: "E1",
          axis: "standards",
          severity: "blocking",
          title: "Refund amounts become floating-point dollars",
          detail: "amount * 100 on a float is not integer cents.",
          location: { path: "src/payments.ts", line: 4 },
        },
        {
          id: "E2",
          axis: "standards",
          severity: "note",
          title: "Refund log is noisy",
          detail: "Every refund logs twice.",
        },
      ],
    });
    const carried = { ...review, findings: [{ ...review.findings[0], earlier: "E1" }] };
    await startReviewer(localRepository, (message) =>
      message.turn === 0
        ? { calls: reading, result: carried }
        : {
            result: {
              ...carried,
              withdrawn: [
                { earlier: "E2", reason: "The refund logs once; the log was a misread." },
              ],
            },
          },
    );

    const task = await settled(id, "completed", "failed");
    expect(task.state).toBe("completed");
    expect(eve?.messages[0]?.message).toContain("- E2 (note, standards) with no location");
    expect(eve?.messages[1]?.message).toContain(
      "earlier finding E2 has no follow-up: carry it as a finding with earlier E2, or list it in resolved or withdrawn",
    );
    const report = reportOf(id);
    expect(report.findings.map((finding) => finding.earlier)).toEqual(["E1"]);
    expect(report.withdrawn).toEqual([
      { earlier: "E2", reason: "The refund logs once; the log was a misread." },
    ]);
    expect(report.resolved).toBeUndefined();
  }, 30_000);

  it("fails just the task when the hub refuses repository access, before any model turn", async () => {
    await startReviewer();
    const id = fake.admit("review", requestOf(automaticId()));

    const task = await settled(id, "failed");
    expect(task.failure?.reason).toBe(
      "access-refused: Repository access refused: the fake grants no repository access",
    );
    expect(fake.calls("repositoryAccess").map((call) => call.input)).toEqual([
      { taskId: id, epoch: 1 },
    ]);
    expect(eve?.sessions).toEqual([]);
    expect(logs.join("\n")).not.toMatch(/halted: /);
  }, 30_000);

  it("halts with the hub's reason when the hub is misconfigured, before any model turn", async () => {
    fake.grantRepositoryAccess(() => {
      throw new BoardRefusal("hub-misconfigured", "GITHUB_APP_PRIVATE_KEY is not set");
    });
    await startReviewer();
    fake.admit("review", requestOf(automaticId()));

    const log = await until(
      async () => logs.join("\n"),
      (text) => /halted: /.test(text),
      10_000,
    );
    expect(log).toMatch(/halted: .*GITHUB_APP_PRIVATE_KEY is not set/);
    expect(eve?.sessions).toEqual([]);
  }, 30_000);
});

describe("review tasks on the hub", () => {
  it("completes the task for a FAIL verdict as for the PASS of a general review", async () => {
    const general: ReviewReportFields = {
      ...failingReview,
      verdict: "PASS",
      findings: [],
      coverage: { standards: "performed", spec: "unavailable" },
    };
    const first = fake.admit("review");
    const second = fake.admit("review");
    const results = [failingReview, general];
    worker = startAgentWorker({
      board: fake.client(machineKey),
      type: agentTaskType(reviewer),
      run: async () => results.shift() ?? general,
      log: (line) => logs.push(line),
      retryDelayMs: 0,
    });

    const verdicts = [];
    for (const id of [first, second]) {
      verdicts.push((await settled(id, "completed")).result?.review?.verdict);
    }
    expect(verdicts).toEqual(["FAIL", "PASS"]);
  });
});
