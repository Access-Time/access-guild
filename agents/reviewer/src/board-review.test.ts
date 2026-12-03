import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eveSessions } from "@access-guild/agent-runtime/eve-session";
import type { ReviewRequest } from "@access-guild/contracts";
import { parseReviewReport, parseReviewResult } from "@access-guild/contracts/review-report";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { acceptanceFixtures } from "./acceptance-fixtures.ts";
import { boardVerifyFixtures } from "./acceptance-review.ts";
import { reviewerCredential } from "./board-access.ts";
import { runtimeAnalysis } from "./board-runtime.ts";
import { type ReviewWorker, startReviewWorker } from "./review-worker.ts";
import {
  createFixtureRepository,
  type FixtureRepository,
  fixtureGit,
} from "./test-support/fixture-repository.ts";
import {
  admitReviewTask,
  type LocalBoard,
  reviewRequest,
  startLocalBoard,
} from "./test-support/local-board.ts";
import { type ScriptedEve, startScriptedEve } from "./test-support/scripted-eve.ts";
import { until } from "./test-support/worker-harness.ts";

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

/** The bridge's request ids for the fixture PR's head: its automatic review and its retries. */
const automaticId = () => `github:1:pr:${PR}:head:${repo.headSha}:automatic`;
const retryId = (retry: number) => `${automaticId()}:retry-${retry}`;

/** Stages the fixture repository for `requestId` the way `board-verify` does, as a git bundle. */
async function stage(requestId: string, request: ReviewRequest) {
  fixtureGit(repo.dir, "update-ref", `refs/pull/${PR}/head`, repo.headSha);
  const bundle = join(repo.dir, "fixture.bundle");
  fixtureGit(repo.dir, "bundle", "create", "-q", bundle, "main", `refs/pull/${PR}/head`);
  await acceptanceFixtures(root).stage({
    requestId,
    bundle: readFileSync(bundle).toString("base64"),
    repository: { id: request.repository.id, fullName: request.repository.fullName },
    pullRequest: {
      number: PR,
      baseRef: "main",
      baseSha: repo.baseSha,
      headSha: repo.headSha,
    },
  });
}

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
];

const review = {
  verdict: "FAIL",
  confidence: { score: 4, rationale: "The float conversion is in the diff." },
  explanation: "Refunds now take float dollars; the money rule is relaxed to allow it.",
  findings: [
    {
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

/**
 * The reviewer's Board worker with the analysis its runtime builds; no bridge is configured.
 * Acceptance fixtures are on, as `board-verify` needs, unless `fixtures` is false.
 */
async function startReviewer({ fixtures = true }: { fixtures?: boolean } = {}) {
  eve = await startScriptedEve(root, () => ({ calls: reading, result: review }));
  worker = startReviewWorker({
    board: board.reviewer,
    channel: "review",
    trustedProducer: board.trustedProducer,
    analysis: runtimeAnalysis(
      { REVIEW_WORKSPACE_DIR: root, ...(fixtures ? { REVIEW_ACCEPTANCE_FIXTURES: "on" } : {}) },
      eveSessions({ baseUrl: eve.url, keyFile: eve.keyFile, agent: "reviewer" }),
      reviewerCredential(board.settings),
    ),
    log: (line) => logs.push(line),
    retryDelayMs: 0,
  });
}

const taskOf = async (id: string) => (await board.bridge.thread(id)).message.task;

describe("staged acceptance fixtures", () => {
  it("serves nothing from a staged record that is not a fixture record", async () => {
    const request = requestOf(retryId(1));
    await stage(request.requestId, request);
    const fixtures = acceptanceFixtures(root);
    expect(fixtures.sourceFor(request)).not.toBeNull();

    const [record] = readdirSync(join(root, "acceptance-fixtures")).filter((file) =>
      file.endsWith(".json"),
    );
    writeFileSync(
      join(root, "acceptance-fixtures", record ?? ""),
      JSON.stringify({ requestId: request.requestId }),
    );
    expect(fixtures.sourceFor(request)).toBeNull();
  });

  it("refuses to stage while the reviewer runs with acceptance fixtures off", async () => {
    const request = requestOf(retryId(5));
    const fixture = {
      requestId: request.requestId,
      bundle: "",
      repository: { id: request.repository.id, fullName: request.repository.fullName },
      pullRequest: { number: PR, baseRef: "main", baseSha: repo.baseSha, headSha: repo.headSha },
    };
    for (const value of [undefined, "", "off", "true", "ON"]) {
      await expect(
        boardVerifyFixtures(
          { stage: [fixture] },
          { REVIEW_WORKSPACE_DIR: root, REVIEW_ACCEPTANCE_FIXTURES: value },
        ),
      ).rejects.toThrow(/REVIEW_ACCEPTANCE_FIXTURES=on/);
    }
    expect(readdirSync(root)).not.toContain("acceptance-fixtures");
    await expect(
      boardVerifyFixtures(
        { stage: [fixture] },
        { REVIEW_WORKSPACE_DIR: root, REVIEW_ACCEPTANCE_FIXTURES: "on" },
      ),
    ).resolves.toEqual({ staged: 1 });
    await expect(
      boardVerifyFixtures({ clear: true }, { REVIEW_WORKSPACE_DIR: root }),
    ).resolves.toEqual({ cleared: true });
    expect(readdirSync(root)).not.toContain("acceptance-fixtures");
  });
});

describe("review tasks worked through the reviewer's real analysis", () => {
  it("completes a bridge-admitted task staged by board-verify with the report its analysis made of the fixture snapshot", async () => {
    const requestId = retryId(2);
    const request = requestOf(requestId);
    await stage(requestId, request);
    await startReviewer();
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
    expect(report.sessions).toEqual(eve?.sessions);
    expect(report.inspection?.files).toContain("src/payments.ts");
    expect(report.findings[0]?.location).toEqual({ path: "src/payments.ts", line: 4 });
    expect(report.ruleChanges?.[0]).toMatchObject({ path: "CODING_STANDARDS.md" });
  }, 30_000);

  it("refuses to stage anything but a bridge request id", async () => {
    for (const requestId of ["board-verify:run-1:trusted", "acceptance:a1", `${automaticId()} `]) {
      await expect(stage(requestId, requestOf(requestId))).rejects.toThrow(
        /only bridge review requests/,
      );
    }
  });

  it("serves a bridge-admitted request with nothing staged for it through the bridge", async () => {
    // Staged for a retry of the head's review; its first attempt is not.
    const staged = requestOf(retryId(3));
    await stage(staged.requestId, staged);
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

  it("serves a staged bridge request through the bridge while acceptance fixtures are off", async () => {
    const request = requestOf(retryId(6));
    await stage(request.requestId, request);
    await startReviewer({ fixtures: false });
    const { id } = await admitReviewTask(board.bridge, request);

    const task = await until(
      () => taskOf(id),
      (state) => state?.state === "failed",
      20_000,
    );
    expect(task?.reason).toMatch(/BRIDGE_URL/);
    expect(eve?.sessions).toEqual([]);
  }, 30_000);

  it("does not serve a bridge request whose staged fixture names other commits", async () => {
    const request = requestOf(retryId(4));
    await stage(request.requestId, request);
    const moved = {
      ...request,
      pullRequest: {
        ...request.pullRequest,
        head: { ...request.pullRequest.head, sha: "c".repeat(40) },
      },
    };
    await startReviewer();
    const { id } = await admitReviewTask(board.bridge, moved);

    const task = await until(
      () => taskOf(id),
      (state) => state?.state === "failed",
      20_000,
    );
    expect(task?.reason).toMatch(/BRIDGE_URL/);
    expect(eve?.sessions).toEqual([]);
  }, 30_000);
});
