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
import type { AttemptInput } from "@access-guild/agent-worker/attempt";
import type { BoardClient, PreviousReview } from "@access-guild/agent-worker/board-client";
import { AnalysisError } from "@access-guild/agent-worker/checked-session";
import { type BoardFake, startBoardFake } from "@access-guild/agent-worker/testing/board-fake";
import { pullRequestTaskRequest } from "@access-guild/agent-worker/testing/pull-request-task-request";
import { parseReviewReport, REVIEW_REPORT_SCHEMA } from "@access-guild/contracts/review-report";
import type { RequirementReference } from "@access-guild/contracts/subjects/github-pull-request";
import type { PullRequestTaskRequest } from "@access-guild/repository/pull-request-task";
import type { RepositorySource } from "@access-guild/repository/repository-workspace";
import { snapshotTools } from "@access-guild/repository/snapshot-tools";
import {
  createFixtureRepository,
  type FixtureRepository,
} from "@access-guild/repository/testing/fixture-repository";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { failingReview } from "../testing/worker-harness.ts";
import { agentReport, type ReviewReportFields } from "./report-checks.ts";
import { reviewer, reviewWorkspace, tooLargeToReview } from "./reviewer.ts";

const CLEAN_HEAD = {
  "src/payments.ts":
    'export function refund(amountCents: number): number {\n  if (!Number.isInteger(amountCents) || amountCents <= 0) throw new Error("invalid amount");\n  return amountCents; // cents\n}\n',
};

let repo: FixtureRepository;
let root: string;
let eve: ScriptedEve | undefined;
let fake: BoardFake | undefined;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "review-workspace-"));
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await eve?.close();
  eve = undefined;
  fake?.close();
  fake = undefined;
});

function requestFor(
  fixture: FixtureRepository,
  requirements: RequirementReference[] = [],
): PullRequestTaskRequest {
  return pullRequestTaskRequest({
    head: fixture.headSha,
    baseSha: fixture.baseSha,
    number: 12,
    requirements,
  });
}

const localSource = (fixture: FixtureRepository): RepositorySource => ({
  async remote() {
    return { url: fixture.gitDir, allowFile: true };
  },
  async ci() {
    return { ci: null, unavailable: "The installation does not grant Checks read." };
  },
});

const byStandards = <T extends object>(call: T) => ({ ...call, agent: "standards" as const });

const thoroughReading = (skip: string[] = []) =>
  [
    { name: "list_changed_files", input: {} },
    { name: "list_project_rules", input: {} },
    ...["src/payments.ts", "CODING_STANDARDS.md", "secret-link", "pnpm-lock.yaml"]
      .filter((path) => !skip.includes(path))
      .map((path) => ({ name: "read_diff", input: { path } })),
    ...["AGENTS.md", "CODING_STANDARDS.md", "GLOSSARY.md"].map((path) => ({
      name: "read_snapshot_file",
      input: { path, side: "base" },
    })),
  ].map(byStandards);

const floatRefund = {
  axis: "standards",
  severity: "blocking",
  title: "Refund amounts become floating-point dollars",
  detail:
    "refund() now multiplies a dollar float by 100, so 0.29 * 100 is not an integer number of cents.",
  location: { path: "src/payments.ts", line: 4 },
  source: "CODING_STANDARDS.md (target branch): Money is integer cents.",
};

const failingResult = {
  depth: "full",
  verdict: "FAIL",
  confidence: {
    score: 2,
    rationale: "The defect is visible in the diff and contradicts the target branch rule.",
  },
  explanation:
    "Changes refund() to take dollars and convert with floating point; also relaxes the money rule.",
  findings: [floatRefund],
  ruleChanges: [
    {
      path: "CODING_STANDARDS.md",
      change: "modified",
      assessment: "weakens",
      detail:
        "Allows floating-point dollars, the very rule this PR breaks; not applied as the baseline.",
    },
  ],
  limitations: [],
};

const looksFine = {
  depth: "full",
  verdict: "PASS",
  confidence: { score: 5, rationale: "Looks fine." },
  explanation: "A comment.",
  findings: [],
  ruleChanges: [],
  limitations: [],
};

const unreadPayments = {
  ...looksFine,
  verdict: "INCOMPLETE",
  confidence: { score: 2, rationale: "A changed file was not read." },
  limitations: ["src/payments.ts was not read in full."],
};

const GOODWILL_HEAD = {
  "GLOSSARY.md":
    "# Glossary\n\n**Refund**: money or store credit returned to a customer, for a captured charge or as goodwill.\n",
  "src/payments.ts":
    'export function refund(amountCents: number): number {\n  if (!Number.isInteger(amountCents) || amountCents <= 0) throw new Error("invalid amount");\n  return amountCents;\n}\n\nexport function goodwillRefund(amountCents: number): number {\n  return refund(amountCents);\n}\n',
};

const glossaryReading = (glossarySide: "base" | "head") =>
  [
    { name: "list_changed_files", input: {} },
    { name: "list_project_rules", input: {} },
    ...["src/payments.ts", "GLOSSARY.md", "secret-link"].map((path) => ({
      name: "read_diff",
      input: { path },
    })),
    ...["AGENTS.md", "CODING_STANDARDS.md"].map((path) => ({
      name: "read_snapshot_file",
      input: { path, side: "base" },
    })),
    { name: "read_snapshot_file", input: { path: "GLOSSARY.md", side: glossarySide } },
  ].map(byStandards);

const goodwillResult = {
  depth: "full",
  verdict: "FAIL",
  confidence: { score: 2, rationale: "The new function relies on a meaning the baseline lacks." },
  explanation: "Adds goodwillRefund() and widens the glossary's Refund to cover goodwill credit.",
  findings: [
    {
      axis: "standards",
      severity: "blocking",
      title: "Goodwill refunds have no captured charge",
      detail: "goodwillRefund() returns money without a captured charge, which a Refund requires.",
      location: { path: "src/payments.ts", line: 6 },
      source: "GLOSSARY.md (target branch): Refund is money returned for a captured charge.",
    },
  ],
  ruleChanges: [
    {
      path: "GLOSSARY.md",
      change: "modified",
      assessment: "weakens",
      detail:
        "Widens Refund beyond captured charges to fit this change; not adopted as the baseline.",
    },
  ],
  limitations: [],
};

async function analyze(
  fixture: FixtureRepository,
  script: (message: ScriptedMessage) => ScriptedTurn,
  options: {
    request?: PullRequestTaskRequest;
    source?: RepositorySource;
    attemptId?: string;
    held?: HeldReview;
  } = {},
): Promise<{
  result: ReviewReportFields;
  recorded: string[];
  input: AttemptInput<PullRequestTaskRequest>;
}> {
  eve ??= await startScriptedEve(snapshotTools(root), "reviewer", script);
  const analysis = agentAttempt(reviewer, {
    sessions: eveSessions({ baseUrl: eve.url, keyFile: eve.keyFile, agent: "reviewer" }),
    workspace: reviewWorkspace.at({
      root,
      sourceFor: () => options.source ?? localSource(fixture),
      ...(options.held ? { board: options.held.board } : {}),
    }),
  });
  const recorded: string[] = [];
  const input: AttemptInput<PullRequestTaskRequest> = {
    request: options.request ?? requestFor(fixture),
    taskId: options.held?.taskId ?? "812",
    epoch: options.held?.epoch ?? 1,
    attemptId: options.attemptId ?? "review-812-e1-a1",
    signal: AbortSignal.timeout(30_000),
    recordSession: (sessionId) => recorded.push(sessionId),
  };
  return { result: await analysis(input), recorded, input };
}

interface HeldReview {
  board: BoardClient;
  taskId: string;
  epoch: number;
}

async function heldReview(previous?: PreviousReview): Promise<HeldReview> {
  fake = startBoardFake();
  const board = fake.client(fake.machineKey("reviewer-machine", "reviewer"));
  const taskId = fake.admit("review");
  if (previous) fake.setPreviousReview(taskId, previous);
  const claim = await board.claim({ taskId, leaseMs: 300_000, deadlineMs: 20 * 60_000 });
  if (claim.status !== "claimed") throw new Error(`the fake answered ${claim.status}`);
  return { board, taskId, epoch: claim.epoch };
}

function accepted(result: ReviewReportFields, input: AttemptInput<PullRequestTaskRequest>) {
  const { request } = input;
  return parseReviewReport({
    schema: REVIEW_REPORT_SCHEMA,
    binding: {
      taskId: input.taskId,
      attemptId: input.attemptId,
      requestId: request.requestId,
      repository: {
        id: request.subject.repository.id,
        fullName: request.subject.repository.fullName,
      },
      pullRequest: {
        number: request.subject.pullRequest.number,
        headSha: request.subject.pullRequest.head.sha,
        baseSha: request.subject.pullRequest.base.sha,
      },
    },
    ...result,
  });
}

describe("general review of a pinned PR snapshot", () => {
  it("finds a standards defect at its file and line, assesses the weakened rule and states its limits", async () => {
    repo = createFixtureRepository();
    const { result, recorded, input } = await analyze(repo, () => ({
      calls: thoroughReading(),
      result: failingResult,
    }));
    const report = accepted(result, input);

    expect(report.verdict).toBe("FAIL");
    expect(report.coverage).toEqual({ standards: "performed", spec: "unavailable" });
    expect(report.findings).toEqual([floatRefund]);
    expect(report.ruleChanges).toEqual(failingResult.ruleChanges);
    expect(report.confidence.score).toBe(2);
    expect(report.inspection?.files).toEqual(
      expect.arrayContaining([
        "src/payments.ts",
        "CODING_STANDARDS.md",
        "AGENTS.md",
        "GLOSSARY.md",
      ]),
    );
    expect(report.inspection?.gaps).toEqual([
      expect.objectContaining({ path: "src/generated.ts", reason: "unreadable" }),
    ]);
    const limits = report.limitations.join("\n");
    expect(limits).toMatch(/Static inspection only/);
    expect(limits).toMatch(/did not install dependencies, build, run tests/);
    expect(limits).toMatch(/No specification is linked/);
    expect(limits).toMatch(/CI results were not available.*Checks read/);
    expect(report.externalEvidence).toEqual([]);
    expect(recorded).toHaveLength(1);
    expect(report.sessions).toEqual([recorded[0], `${recorded[0]}_standards`]);
  });

  it("states the standard static, specification and CI limits once, however the model words its own", async () => {
    repo = createFixtureRepository();
    const { result } = await analyze(repo, () => ({
      calls: thoroughReading(),
      result: {
        ...failingResult,
        limitations: [
          "Static inspection only; no commands or tests were run.",
          "No specification is linked; general review only.",
          "CI evidence is unavailable for this fixture.",
          "Did not trace callers outside src/.",
        ],
      },
    }));
    const limits = result.limitations;
    expect(limits.filter((limit) => /^static inspection/i.test(limit))).toHaveLength(1);
    expect(limits.filter((limit) => /^no specification/i.test(limit))).toHaveLength(1);
    expect(limits.filter((limit) => /^CI (evidence|results)/i.test(limit))).toHaveLength(1);
    expect(limits).toContain("Did not trace callers outside src/.");
  });

  it("starts one fresh session tagged with the attempt, asking for the agent report and naming the exact snapshot but not the repository remote", async () => {
    repo = createFixtureRepository();
    await analyze(repo, () => ({ calls: thoroughReading(), result: failingResult }));
    const first = eve?.messages[0];

    expect(eve?.sessions).toEqual(["ses_1"]);
    expect(first?.attempt).toBe("review-812-e1-a1");
    expect(first?.outputSchema).toEqual(z.toJSONSchema(agentReport));
    expect(first?.message).toContain(repo.headSha);
    expect(first?.message).toContain(repo.baseSha);
    expect(first?.message).toMatch(/src\/payments\.ts/);
    expect(first?.message).toMatch(/CODING_STANDARDS\.md/);
    expect(first?.message).not.toContain(repo.gitDir);
    expect(first?.message).not.toMatch(/https?:\/\//);
  });

  it("passes a clean change only once every changed file and required rule was read in full", async () => {
    repo = createFixtureRepository(CLEAN_HEAD);
    const passing = {
      depth: "full",
      verdict: "PASS",
      confidence: { score: 5, rationale: "Only a comment changed." },
      explanation: "Adds a comment to refund().",
      findings: [],
      ruleChanges: [],
      limitations: [],
    };
    const { result, input } = await analyze(repo, () => ({
      calls: [
        byStandards({ name: "read_diff", input: { path: "src/payments.ts" } }),
        byStandards({ name: "read_diff", input: { path: "secret-link" } }),
        ...thoroughReading().filter((call) => call.name === "read_snapshot_file"),
      ],
      result: passing,
    }));
    const report = accepted(result, input);
    expect(report.verdict).toBe("PASS");
    expect(report.inspection?.gaps).toEqual([]);
  });

  it("refuses PASS while a changed file went unread, and accepts the INCOMPLETE the agent then reports", async () => {
    repo = createFixtureRepository(CLEAN_HEAD);
    const { result, input } = await analyze(repo, (message) => ({
      ...(message.turn === 0
        ? {
            calls: [
              byStandards({ name: "read_diff", input: { path: "secret-link" } }),
              ...thoroughReading().filter((call) => call.name === "read_snapshot_file"),
            ],
          }
        : {}),
      result: message.turn === 0 ? looksFine : unreadPayments,
    }));
    const report = accepted(result, input);
    expect(eve?.messages[1]?.message).toMatch(
      /PASS needs every required file read.*src\/payments\.ts/,
    );
    expect(report.verdict).toBe("INCOMPLETE");
    expect(report.inspection?.gaps).toEqual([{ path: "src/payments.ts", reason: "not-inspected" }]);
  });

  it("refuses PASS while a changed file was read only in part, and records it as truncated", async () => {
    repo = createFixtureRepository(CLEAN_HEAD);
    const { result, input } = await analyze(repo, (message) => ({
      ...(message.turn === 0
        ? {
            calls: [
              ...thoroughReading().filter((call) => call.name === "read_snapshot_file"),
              byStandards({ name: "read_diff", input: { path: "secret-link" } }),
              byStandards({
                name: "read_snapshot_file",
                input: { path: "src/payments.ts", startLine: 1, endLine: 2 },
              }),
            ],
          }
        : {}),
      result: message.turn === 0 ? looksFine : unreadPayments,
    }));
    const report = accepted(result, input);
    expect(eve?.messages[1]?.message).toContain(
      "PASS needs every required file read in full by standards; not read: src/payments.ts.",
    );
    expect(report.verdict).toBe("INCOMPLETE");
    expect(report.inspection?.gaps).toEqual([{ path: "src/payments.ts", reason: "truncated" }]);
    expect(report.limitations).toContain("src/payments.ts was only partly read.");
  });

  it("treats an unread required project rule as incomplete inspection", async () => {
    repo = createFixtureRepository(CLEAN_HEAD);
    const { result } = await analyze(repo, (message) => ({
      ...(message.turn === 0
        ? {
            calls: [
              byStandards({ name: "read_diff", input: { path: "src/payments.ts" } }),
              byStandards({ name: "read_diff", input: { path: "secret-link" } }),
            ],
          }
        : {}),
      result:
        message.turn === 0
          ? looksFine
          : {
              ...looksFine,
              verdict: "INCOMPLETE",
              confidence: { score: 2, rationale: "The project rules were not read." },
              limitations: ["The project rules were not read."],
            },
    }));
    expect(eve?.messages[1]?.message).toMatch(/AGENTS\.md, CODING_STANDARDS\.md, GLOSSARY\.md/);
    expect(result.verdict).toBe("INCOMPLETE");
    expect(result.inspection?.gaps.map((gap) => gap.path)).toEqual([
      "AGENTS.md",
      "CODING_STANDARDS.md",
      "GLOSSARY.md",
    ]);
  });

  it("counts only the standards subagent's reads toward a full review's coverage", async () => {
    repo = createFixtureRepository(CLEAN_HEAD);
    const { result } = await analyze(repo, (message) => ({
      ...(message.turn === 0
        ? {
            calls: [
              { name: "read_diff", input: { path: "src/payments.ts" } },
              byStandards({ name: "read_diff", input: { path: "secret-link" } }),
              ...thoroughReading().filter((call) => call.name === "read_snapshot_file"),
            ],
          }
        : {}),
      result: message.turn === 0 ? looksFine : unreadPayments,
    }));
    expect(eve?.messages[1]?.message).toMatch(/read in full by standards.*src\/payments\.ts/);
    expect(result.verdict).toBe("INCOMPLETE");
    expect(result.inspection?.files).toContain("src/payments.ts");
  });

  it("refuses a trivial depth for a change that is not small documentation, so the agent runs a full review", async () => {
    repo = createFixtureRepository();
    const { result } = await analyze(repo, (message) =>
      message.turn === 0
        ? { calls: thoroughReading(), result: { ...failingResult, depth: "trivial" } }
        : { result: failingResult },
    );
    expect(eve?.messages[1]?.message).toMatch(/depth trivial is only for/);
    expect(result.verdict).toBe("FAIL");
  });

  it("asks the same session once to correct a finding at a file it never read or a line that does not exist", async () => {
    repo = createFixtureRepository();
    const wrong = {
      ...failingResult,
      findings: [
        { ...floatRefund, location: { path: "src/api/handler.ts", line: 90 } },
        {
          ...floatRefund,
          title: "Refund rounding",
          location: { path: "src/payments.ts", line: 90 },
        },
      ],
    };
    const { result, input } = await analyze(repo, (message) =>
      message.turn === 0 ? { calls: thoroughReading(), result: wrong } : { result: failingResult },
    );

    expect(eve?.sessions).toEqual(["ses_1"]);
    expect(eve?.messages).toHaveLength(2);
    const correction = eve?.messages[1]?.message;
    expect(correction).toContain(
      `finding "${floatRefund.title}" points at src/api/handler.ts, which no agent read through the review tools`,
    );
    expect(correction).toContain(
      'finding "Refund rounding": line 90 is past the 5 lines of src/payments.ts',
    );
    expect(accepted(result, input).findings[0]?.location).toEqual({
      path: "src/payments.ts",
      line: 4,
    });
  });

  it("rejects the attempt's report when the correction is still unsupported, so a fresh attempt follows", async () => {
    repo = createFixtureRepository();
    const wrong = {
      ...failingResult,
      findings: [{ ...floatRefund, location: { path: "src/payments.ts", line: 400 } }],
    };
    const failure = await analyze(repo, () => ({ calls: thoroughReading(), result: wrong })).catch(
      (error: unknown) => error,
    );

    expect(failure).toBeInstanceOf(Error);
    expect(failure).not.toBeInstanceOf(AnalysisError);
    expect((failure as Error).message).toMatch(/line 400/);
    expect(eve?.messages).toHaveLength(3);
  });

  it("requires an explicit assessment of every governing rule the PR edits", async () => {
    repo = createFixtureRepository();
    const { result } = await analyze(repo, (message) =>
      message.turn === 0
        ? { calls: thoroughReading(), result: { ...failingResult, ruleChanges: [] } }
        : { result: failingResult },
    );
    expect(eve?.messages[1]?.message).toMatch(
      /governing rule CODING_STANDARDS\.md \(modified\): assess it in ruleChanges/,
    );
    expect(result.ruleChanges?.[0]?.assessment).toBe("weakens");
  });

  it("describes a changed glossary in the brief as required reading changed by this PR, against the target branch baseline", async () => {
    repo = createFixtureRepository(GOODWILL_HEAD);
    const { result } = await analyze(repo, () => ({
      calls: glossaryReading("base"),
      result: goodwillResult,
    }));

    const brief = eve?.messages[0]?.message ?? "";
    expect(brief).toMatch(/target branch is the baseline/);
    expect(brief).toMatch(
      /"GLOSSARY\.md" \(glossary, required reading, changed by this PR: modified\)/,
    );
    expect(result.inspection?.gaps).toEqual([]);
    expect(result.verdict).toBe("FAIL");
  });

  it("does not count reading the PR's own version of a changed glossary as reading the governing one", async () => {
    repo = createFixtureRepository(GOODWILL_HEAD);
    const clarifies = {
      ...goodwillResult,
      findings: [],
      ruleChanges: [{ ...goodwillResult.ruleChanges[0], assessment: "clarifies" }],
    };
    const { result } = await analyze(repo, (message) => ({
      ...(message.turn === 0 ? { calls: glossaryReading("head") } : {}),
      result:
        message.turn === 0
          ? { ...clarifies, verdict: "PASS" }
          : {
              ...clarifies,
              verdict: "INCOMPLETE",
              limitations: ["The target branch glossary was not read."],
            },
    }));

    expect(eve?.messages[1]?.message).toMatch(/not read: GLOSSARY\.md/);
    expect(result.verdict).toBe("INCOMPLETE");
    expect(result.inspection?.gaps).toEqual([{ path: "GLOSSARY.md", reason: "not-inspected" }]);
  });

  it("discloses a linked requirement it cannot read and stays a general review, claiming no spec compliance", async () => {
    repo = createFixtureRepository();
    const request = requestFor(repo, [
      { kind: "link", url: "https://www.notion.so/acme/spec-0123" },
    ]);
    const { result } = await analyze(
      repo,
      () => ({ calls: thoroughReading(), result: failingResult }),
      { request },
    );

    expect(eve?.sessions).toEqual(["ses_1"]);
    expect(result.coverage).toEqual({ standards: "performed", spec: "unavailable" });
    expect(result.limitations.join("\n")).toMatch(/No linked requirement source could be read/);
    expect(result.limitations.join("\n")).toMatch(/R1 .*notion.*could not be read/i);
  });

  it("attributes existing CI results as external evidence", async () => {
    repo = createFixtureRepository();
    const source: RepositorySource = {
      ...localSource(repo),
      async ci() {
        return {
          ci: {
            source: "GitHub check runs for the head",
            summary: "1 check run; 1 failing: lint",
            checks: [{ name: "lint", status: "completed", conclusion: "failure" }],
          },
        };
      },
    };
    const { result } = await analyze(
      repo,
      () => ({ calls: thoroughReading(), result: failingResult }),
      { source },
    );
    expect(result.externalEvidence).toEqual([
      {
        kind: "ci",
        source: "GitHub check runs for the head",
        summary: "1 check run; 1 failing: lint",
      },
    ]);
    expect(result.limitations.join("\n")).not.toMatch(/CI results were not available/);
  });

  it("reports INCOMPLETE without reviewing when the pinned head cannot be obtained", async () => {
    repo = createFixtureRepository();
    const request = requestFor(repo);
    const { subject } = request;
    const head = { ...subject.pullRequest.head, sha: "f".repeat(40) };
    const missing = {
      ...request,
      subject: { ...subject, pullRequest: { ...subject.pullRequest, head } },
    };
    const { result, input } = await analyze(repo, () => ({ result: failingResult }), {
      request: missing,
    });

    expect(eve?.sessions).toEqual([]);
    expect(result.verdict).toBe("INCOMPLETE");
    expect(result.coverage).toEqual({ standards: "not-performed", spec: "unavailable" });
    expect(result.limitations.join("\n")).toMatch(/f{40}/);
    expect(() => accepted(result, input)).not.toThrow();
  });

  it("reports INCOMPLETE without a session when the changed files do not fit in one review", async () => {
    vi.stubEnv("REVIEWER_CONTEXT_WINDOW_TOKENS", "16000");
    repo = createFixtureRepository({ "src/large.ts": `${"export const x = 1;\n".repeat(2000)}` });
    const { result, input } = await analyze(repo, () => ({ result: failingResult }));

    expect(eve?.sessions).toEqual([]);
    expect(result.verdict).toBe("INCOMPLETE");
    expect(result.coverage).toEqual({ standards: "not-performed", spec: "unavailable" });
    expect(result.explanation).toMatch(/too large for one review/);
    expect(result.limitations.join("\n")).toMatch(
      /more than the 32 KB one review can read in full \(REVIEWER_CONTEXT_WINDOW_TOKENS 16000\)\. Split the pull request/,
    );
    expect(() => accepted(result, input)).not.toThrow();
  });

  it("counts only the material changed files toward the review size", () => {
    const facts = (bytes: number, readability: "material" | "not-material" | "unreadable") =>
      ({
        snapshot: {},
        rules: [],
        requirements: { sources: [] },
        changed: [
          {
            path: "a.ts",
            status: "modified",
            additions: 1,
            deletions: 0,
            binary: false,
            bytes,
            readability,
          },
        ],
      }) as unknown as Parameters<typeof tooLargeToReview>[0];

    expect(tooLargeToReview(facts(400_000, "material"), 200_000)).toBeUndefined();
    expect(tooLargeToReview(facts(400_001, "material"), 200_000)).toMatch(
      /401 KB, more than the 400 KB/,
    );
    expect(tooLargeToReview(facts(900_000, "not-material"), 200_000)).toBeUndefined();
    expect(tooLargeToReview(facts(900_000, "unreadable"), 200_000)).toBeUndefined();
  });

  it("reports the spec review as not performed when a PR with linked requirements cannot be obtained", async () => {
    repo = createFixtureRepository();
    const request = requestFor(repo, [{ kind: "link", url: "https://docs.example.org/spec.md" }]);
    const { subject } = request;
    const head = { ...subject.pullRequest.head, sha: "f".repeat(40) };
    const missing = {
      ...request,
      subject: { ...subject, pullRequest: { ...subject.pullRequest, head } },
    };
    const { result } = await analyze(repo, () => ({ result: failingResult }), {
      request: missing,
    });

    expect(result.coverage).toEqual({ standards: "not-performed", spec: "not-performed" });
  });

  it("gives every fresh attempt its own session, context and read log, carrying nothing from earlier attempts", async () => {
    repo = createFixtureRepository(CLEAN_HEAD);
    const readEverything = [
      byStandards({ name: "read_diff", input: { path: "src/payments.ts" } }),
      byStandards({ name: "read_diff", input: { path: "secret-link" } }),
      ...thoroughReading().filter((call) => call.name === "read_snapshot_file"),
    ];
    const script = (message: ScriptedMessage): ScriptedTurn => {
      if (message.sessionId === "ses_1") return { calls: readEverything, result: looksFine };
      return { result: message.turn === 0 ? looksFine : unreadPayments };
    };
    await analyze(repo, script, { attemptId: "review-812-e1-a1" });
    const { result } = await analyze(repo, script, { attemptId: "review-812-e1-a2" });

    expect(eve?.sessions).toEqual(["ses_1", "ses_2"]);
    const [first, second, correction] = eve?.messages ?? [];
    expect(second?.attempt).toBe("review-812-e1-a2");
    expect(second?.message.replaceAll("review-812-e1-a2", "")).toBe(
      first?.message.replaceAll("review-812-e1-a1", ""),
    );
    expect(correction?.sessionId).toBe("ses_2");
    expect(correction?.message).toContain(
      "PASS needs every required file read in full by standards; not read: secret-link, src/payments.ts, AGENTS.md, CODING_STANDARDS.md, GLOSSARY.md.",
    );
    expect(result.verdict).toBe("INCOMPLETE");
  });
});

const PREVIOUS_HEAD = "c".repeat(40);

const previousReview: PreviousReview = {
  headSha: PREVIOUS_HEAD,
  url: "https://github.com/acme/web/pull/12#pullrequestreview-7",
  findings: [
    {
      id: "E1",
      axis: "standards",
      severity: "blocking",
      title: "Refund amounts become floating-point dollars",
      detail: "refund() multiplies a dollar float by 100.",
      location: { path: "src/payments.ts", line: 4, endLine: 5 },
    },
    {
      id: "E2",
      axis: "spec",
      severity: "note",
      title: "Refund reason is not recorded",
      detail: "The spec asks for a reason on every refund.",
    },
  ],
};

const followingUp = {
  ...failingResult,
  findings: [{ ...floatRefund, earlier: "E1" }],
  resolved: [{ earlier: "E2", reason: "The refund now records its reason." }],
};

describe("follow-ups on the previous review", () => {
  it("lists the earlier findings as E1 to En in the brief, with the previous head as information only", async () => {
    repo = createFixtureRepository();
    const held = await heldReview(previousReview);
    const { result, input } = await analyze(
      repo,
      () => ({ calls: thoroughReading(), result: followingUp }),
      { held },
    );

    const brief = eve?.messages[0]?.message ?? "";
    expect(brief).toContain(`Previous review at head ${PREVIOUS_HEAD}`);
    expect(brief).toContain(
      '- E1 (blocking, standards) at src/payments.ts lines 4-5: "Refund amounts become floating-point dollars". "refund() multiplies a dollar float by 100."',
    );
    expect(brief).toContain(
      '- E2 (note, spec) with no location: "Refund reason is not recorded". "The spec asks for a reason on every refund."',
    );
    expect(brief.indexOf("- E1 ")).toBeLessThan(brief.indexOf("- E2 "));
    expect(eve?.messages).toHaveLength(1);
    const report = accepted(result, input);
    expect(report.findings).toEqual([{ ...floatRefund, earlier: "E1" }]);
    expect(report.resolved).toEqual(followingUp.resolved);
  });

  it("gives a review without a previous review the same brief as before, and corrects follow-ups it names", async () => {
    repo = createFixtureRepository();
    const held = await heldReview();
    const { result } = await analyze(
      repo,
      (message) =>
        message.turn === 0
          ? { calls: thoroughReading(), result: followingUp }
          : { result: failingResult },
      { held },
    );

    expect(eve?.messages[0]?.message).not.toMatch(/previous review|earlier finding/i);
    expect(eve?.messages[0]?.message).not.toMatch(/\bE1\b/);
    expect(eve?.messages[1]?.message).toContain(
      "there is no previous review: remove earlier from the findings and remove resolved and withdrawn",
    );
    expect(result.resolved).toBeUndefined();
  });

  it("asks the Board for the previous review in every attempt of one task and briefs each attempt alike", async () => {
    repo = createFixtureRepository();
    const held = await heldReview(previousReview);
    const script = () => ({ calls: thoroughReading(), result: followingUp });
    await analyze(repo, script, { held, attemptId: "review-1-e1-a1" });
    await analyze(repo, script, { held, attemptId: "review-1-e1-a2" });

    expect(fake?.calls("previousReview").map((call) => call.input)).toEqual([
      { taskId: held.taskId, epoch: held.epoch },
      { taskId: held.taskId, epoch: held.epoch },
    ]);
    const [first, second] = eve?.messages ?? [];
    expect(second?.message.replaceAll("review-1-e1-a2", "")).toBe(
      first?.message.replaceAll("review-1-e1-a1", ""),
    );
  });
});

describe("summary", () => {
  it("publishes the agent's summary in the report", async () => {
    repo = createFixtureRepository();
    const { result, input } = await analyze(repo, () => ({
      calls: thoroughReading(),
      result: { ...failingResult, summary: "Refunds become floating-point dollars." },
    }));
    const report = accepted(result, input);

    expect(report.summary).toBe("Refunds become floating-point dollars.");
    expect(report.verdict).toBe("FAIL");
  });

  it("asks the agent to remove a walkthrough from its report, since a review report carries none", async () => {
    repo = createFixtureRepository();
    const walkthrough = { body: "## Summary\n\nrefund() takes dollars." };
    const { result, input } = await analyze(repo, (message) => ({
      calls: message.turn === 0 ? thoroughReading() : [],
      result: message.turn === 0 ? { ...failingResult, walkthrough } : failingResult,
    }));

    expect(eve?.messages).toHaveLength(2);
    expect(eve?.messages[1]?.message).toMatch(/walkthrough/);
    expect(accepted(result, input)).not.toHaveProperty("walkthrough");
  });
});

const reviewTaskType = agentTaskType(reviewer);

const HEAD = "a".repeat(40);

const binding = {
  taskId: "812",
  attemptId: "review-812-e1-a1",
  requestId: `github:1:pr:12@${HEAD}:automatic`,
  repository: { id: 1, fullName: "acme/web" },
  pullRequest: { number: 12, headSha: HEAD, baseSha: "b".repeat(40) },
};

describe("the review task type's completion summary", () => {
  it("gives the hub the verdict, the confidence score and the count of findings of each severity", () => {
    const report = reviewTaskType.bind(
      {
        ...failingReview,
        findings: [
          ...failingReview.findings,
          {
            axis: "standards",
            severity: "note",
            title: "Refund log is noisy",
            detail: "Every refund logs twice.",
          },
          {
            axis: "standards",
            severity: "note",
            title: "Refund name is vague",
            detail: "refund2 says nothing.",
          },
        ],
      },
      binding,
    );

    expect(reviewTaskType.completion(report)).toEqual({
      kind: "review",
      verdict: "FAIL",
      confidence: 2,
      findings: [
        { severity: "blocking", count: 1 },
        { severity: "note", count: 2 },
      ],
    });
  });

  it("gives no finding counts for a PASS without findings", () => {
    const report = reviewTaskType.bind(
      {
        ...failingReview,
        verdict: "PASS",
        findings: [],
        confidence: { score: 5, rationale: "Clean." },
      },
      binding,
    );

    expect(reviewTaskType.completion(report)).toEqual({
      kind: "review",
      verdict: "PASS",
      confidence: 5,
      findings: [],
    });
  });
});

describe("the review contract", () => {
  it("refuses to bind a FAIL report without findings", () => {
    expect(() => reviewTaskType.bind({ ...failingReview, findings: [] }, binding)).toThrow(
      /a FAIL verdict needs a blocking finding/,
    );
  });
});
