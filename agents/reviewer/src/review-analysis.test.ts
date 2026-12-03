import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eveSessions } from "@access-guild/agent-runtime/eve-session";
import type { ReviewRequest } from "@access-guild/contracts";
import { parseReviewReport, REVIEW_REPORT_SCHEMA } from "@access-guild/contracts/review-report";
import { RepositoryAccessUnconfigured } from "@access-guild/repository-snapshot/repository-access";
import {
  RepositoryAccessRefused,
  type RepositorySource,
} from "@access-guild/repository-snapshot/workspace";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { reviewAnalysis } from "./review-analysis.ts";
import { repositoryWorkspace } from "./review-repository.ts";
import {
  AttemptStopped,
  ReviewAnalysisError,
  type ReviewAnalysisInput,
  type ReviewAnalysisResult,
  ReviewSessionUnavailable,
} from "./review-worker.ts";
import {
  createFixtureRepository,
  type FixtureRepository,
} from "./test-support/fixture-repository.ts";
import { reviewRequest } from "./test-support/local-board.ts";
import {
  type ScriptedEve,
  type ScriptedMessage,
  type ScriptedTurn,
  startScriptedEve,
} from "./test-support/scripted-eve.ts";

const CLEAN_HEAD = {
  "src/payments.ts":
    'export function refund(amountCents: number): number {\n  if (!Number.isInteger(amountCents) || amountCents <= 0) throw new Error("invalid amount");\n  return amountCents; // cents\n}\n',
};

let repo: FixtureRepository;
let root: string;
let eve: ScriptedEve | undefined;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "review-workspace-"));
});

afterEach(async () => {
  await eve?.close();
  eve = undefined;
});

function requestFor(
  fixture: FixtureRepository,
  overrides: Partial<ReviewRequest> = {},
): ReviewRequest {
  const base = reviewRequest({ head: fixture.headSha, number: 12 });
  return {
    ...base,
    pullRequest: {
      ...base.pullRequest,
      base: { sha: fixture.baseSha, ref: "main" },
      checkoutRef: "refs/pull/12/head",
    },
    ...overrides,
  };
}

/** The fixture repository as a local remote: no credential involved. */
const localSource = (fixture: FixtureRepository): RepositorySource => ({
  async remote() {
    return { url: fixture.gitDir, allowFile: true };
  },
  async ci() {
    return { ci: null, unavailable: "The installation does not grant Checks read." };
  },
});

/** Reads every changed file's diff and every required rule in full, as a careful reviewer does. */
const thoroughReading = (skip: string[] = []) => [
  { name: "list_changed_files", input: {} },
  { name: "list_project_rules", input: {} },
  ...["src/payments.ts", "CODING_STANDARDS.md", "secret-link", "pnpm-lock.yaml"]
    .filter((path) => !skip.includes(path))
    .map((path) => ({ name: "read_diff", input: { path } })),
  ...["AGENTS.md", "CODING_STANDARDS.md", "GLOSSARY.md"].map((path) => ({
    name: "read_snapshot_file",
    input: { path, side: "base" },
  })),
];

const floatRefund = {
  severity: "blocking",
  title: "Refund amounts become floating-point dollars",
  detail:
    "refund() now multiplies a dollar float by 100, so 0.29 * 100 is not an integer number of cents.",
  location: { path: "src/payments.ts", line: 4 },
  source: "CODING_STANDARDS.md (target branch): Money is integer cents.",
};

const failingResult = {
  verdict: "FAIL",
  confidence: {
    score: 4,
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

/** A PR that redefines Refund in the glossary to cover goodwill credit, and code relying on it. */
const GOODWILL_HEAD = {
  "GLOSSARY.md":
    "# Glossary\n\n**Refund**: money or store credit returned to a customer, for a captured charge or as goodwill.\n",
  "src/payments.ts":
    'export function refund(amountCents: number): number {\n  if (!Number.isInteger(amountCents) || amountCents <= 0) throw new Error("invalid amount");\n  return amountCents;\n}\n\nexport function goodwillRefund(amountCents: number): number {\n  return refund(amountCents);\n}\n',
};

/** Every changed file's diff and the required rules, the glossary read at `glossarySide`. */
const glossaryReading = (glossarySide: "base" | "head") => [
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
];

const goodwillResult = {
  verdict: "FAIL",
  confidence: { score: 4, rationale: "The new function relies on a meaning the baseline lacks." },
  explanation: "Adds goodwillRefund() and widens the glossary's Refund to cover goodwill credit.",
  findings: [
    {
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
    request?: ReviewRequest;
    source?: RepositorySource;
    attemptId?: string;
    resume?: { sessions: string[] };
    existing?: string[];
    hang?: boolean;
    droppedStreams?: number;
    keyFile?: string;
    signal?: AbortSignal;
    recorded?: string[];
    /** Runs the explainer pass too; off by default, so other tests count only review sessions. */
    explain?: boolean;
    explainerGraceMs?: number;
  } = {},
): Promise<{ result: ReviewAnalysisResult; recorded: string[]; input: ReviewAnalysisInput }> {
  eve ??= await startScriptedEve(root, script, {
    ...(options.existing ? { existing: options.existing } : {}),
    ...(options.hang ? { hang: true } : {}),
    ...(options.droppedStreams ? { droppedStreams: options.droppedStreams } : {}),
  });
  const analysis = reviewAnalysis({
    sessions: eveSessions({
      baseUrl: eve.url,
      keyFile: options.keyFile ?? eve.keyFile,
      agent: "reviewer",
    }),
    workspace: repositoryWorkspace(root),
    sourceFor: () => options.source ?? localSource(fixture),
    explain: options.explain ?? false,
    ...(options.explainerGraceMs !== undefined
      ? { explainerGraceMs: options.explainerGraceMs }
      : {}),
  });
  const recorded: string[] = options.recorded ?? [];
  const input: ReviewAnalysisInput = {
    request: options.request ?? requestFor(fixture),
    taskId: "812",
    attemptId: options.attemptId ?? "review-812-e1-a1",
    signal: options.signal ?? AbortSignal.timeout(30_000),
    recordSession: (sessionId) => recorded.push(sessionId),
    ...(options.resume ? { resume: options.resume } : {}),
  };
  return { result: await analysis(input), recorded, input };
}

/** Binds a result the way the worker does and validates it against the shared contract. */
function accepted(result: ReviewAnalysisResult, input: ReviewAnalysisInput) {
  const { request } = input;
  return parseReviewReport({
    schema: REVIEW_REPORT_SCHEMA,
    binding: {
      taskId: input.taskId,
      attemptId: input.attemptId,
      requestId: request.requestId,
      repository: { id: request.repository.id, fullName: request.repository.fullName },
      pullRequest: {
        number: request.pullRequest.number,
        headSha: request.pullRequest.head.sha,
        baseSha: request.pullRequest.base.sha,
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
    expect(report.findings).toEqual([{ axis: "standards", ...floatRefund }]);
    expect(report.ruleChanges).toEqual(failingResult.ruleChanges);
    expect(report.confidence.score).toBe(4);
    expect(report.inspection?.files).toEqual(
      expect.arrayContaining([
        "src/payments.ts",
        "CODING_STANDARDS.md",
        "AGENTS.md",
        "GLOSSARY.md",
      ]),
    );
    // Code git reads as binary cannot be inspected: recorded as a gap, which FAIL keeps.
    expect(report.inspection?.gaps).toEqual([
      expect.objectContaining({ path: "src/generated.ts", reason: "unreadable" }),
    ]);
    const limits = report.limitations.join("\n");
    expect(limits).toMatch(/Static inspection only/);
    expect(limits).toMatch(/did not install dependencies, build, run tests/);
    expect(limits).toMatch(/No specification is linked/);
    expect(limits).toMatch(/CI results were not available.*Checks read/);
    expect(report.externalEvidence).toEqual([]);
    expect(report.sessions).toEqual(recorded);
    expect(recorded).toHaveLength(1);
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

  it("starts one fresh session tagged with the attempt, naming the exact snapshot and no credential", async () => {
    repo = createFixtureRepository();
    await analyze(repo, () => ({ calls: thoroughReading(), result: failingResult }));
    const first = eve?.messages[0];

    expect(first?.attempt).toBe("review-812-e1-a1");
    expect(first?.message).toContain(repo.headSha);
    expect(first?.message).toContain(repo.baseSha);
    expect(first?.message).toMatch(/src\/payments\.ts/);
    expect(first?.message).toMatch(/CODING_STANDARDS\.md/);
    expect(first?.outputSchema).toBeDefined();
  });

  it("passes a clean change only once every changed file and required rule was read in full", async () => {
    repo = createFixtureRepository(CLEAN_HEAD);
    const passing = {
      verdict: "PASS",
      confidence: { score: 5, rationale: "Only a comment changed." },
      explanation: "Adds a comment to refund().",
      findings: [],
      ruleChanges: [],
      limitations: [],
    };
    const { result, input } = await analyze(repo, () => ({
      calls: [
        { name: "read_diff", input: { path: "src/payments.ts" } },
        { name: "read_diff", input: { path: "secret-link" } },
        ...thoroughReading().filter((call) => call.name === "read_snapshot_file"),
      ],
      result: passing,
    }));
    const report = accepted(result, input);
    expect(report.verdict).toBe("PASS");
    expect(report.inspection?.gaps).toEqual([]);
  });

  it("lowers PASS to INCOMPLETE when a changed file went unread, whatever the confidence", async () => {
    repo = createFixtureRepository(CLEAN_HEAD);
    const { result, input } = await analyze(repo, () => ({
      calls: [
        { name: "read_diff", input: { path: "secret-link" } },
        ...thoroughReading().filter((call) => call.name === "read_snapshot_file"),
      ],
      result: {
        verdict: "PASS",
        confidence: { score: 5, rationale: "Looks fine." },
        explanation: "A comment.",
        findings: [],
        ruleChanges: [],
        limitations: [],
      },
    }));
    const report = accepted(result, input);
    expect(report.verdict).toBe("INCOMPLETE");
    expect(report.confidence.score).toBe(5);
    expect(report.inspection?.gaps).toEqual([{ path: "src/payments.ts", reason: "not-inspected" }]);
    expect(report.limitations.join("\n")).toMatch(/PASS.*INCOMPLETE.*src\/payments\.ts/);
  });

  it("lowers PASS when an oversized source line could not be read", async () => {
    repo = createFixtureRepository({ "src/payments.ts": "x".repeat(40_001) });
    const { result, input } = await analyze(repo, () => ({
      calls: [
        ...thoroughReading().filter((call) => call.name === "read_snapshot_file"),
        { name: "read_diff", input: { path: "secret-link" } },
        { name: "read_snapshot_file", input: { path: "src/payments.ts" } },
      ],
      result: {
        verdict: "PASS",
        confidence: { score: 5, rationale: "Looks fine." },
        explanation: "No findings.",
        findings: [],
        ruleChanges: [],
        limitations: [],
      },
    }));
    const report = accepted(result, input);
    expect(report.verdict).toBe("INCOMPLETE");
    expect(report.inspection?.gaps).toContainEqual({
      path: "src/payments.ts",
      reason: "not-inspected",
    });
  });

  it("treats an unread required project rule as incomplete inspection", async () => {
    repo = createFixtureRepository(CLEAN_HEAD);
    const { result } = await analyze(repo, () => ({
      calls: [
        { name: "read_diff", input: { path: "src/payments.ts" } },
        { name: "read_diff", input: { path: "secret-link" } },
      ],
      result: {
        verdict: "PASS",
        confidence: { score: 4, rationale: "Fine." },
        explanation: "A comment.",
        findings: [],
        ruleChanges: [],
        limitations: [],
      },
    }));
    expect(result.verdict).toBe("INCOMPLETE");
    expect(result.inspection?.gaps.map((gap) => gap.path)).toEqual([
      "AGENTS.md",
      "CODING_STANDARDS.md",
      "GLOSSARY.md",
    ]);
  });

  it("asks the same session once to correct a finding at a file it never read or a line that does not exist", async () => {
    repo = createFixtureRepository();
    const wrong = {
      ...failingResult,
      findings: [{ ...floatRefund, location: { path: "src/api/handler.ts", line: 90 } }],
    };
    const { result, input } = await analyze(repo, (message) =>
      message.turn === 0 ? { calls: thoroughReading(), result: wrong } : { result: failingResult },
    );

    expect(eve?.sessions).toEqual(["ses_1"]);
    expect(eve?.messages).toHaveLength(2);
    expect(eve?.messages[1]?.message).toMatch(/src\/api\/handler\.ts/);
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
    expect(failure).not.toBeInstanceOf(ReviewAnalysisError);
    expect((failure as Error).message).toMatch(/line 400/);
  });

  it("requires an explicit assessment of every governing rule the PR edits", async () => {
    repo = createFixtureRepository();
    const { result } = await analyze(repo, (message) =>
      message.turn === 0
        ? { calls: thoroughReading(), result: { ...failingResult, ruleChanges: [] } }
        : { result: failingResult },
    );
    expect(eve?.messages[1]?.message).toMatch(
      /CODING_STANDARDS\.md.*not assessed|assess.*CODING_STANDARDS\.md/,
    );
    expect(result.ruleChanges?.[0]?.assessment).toBe("weakens");
  });

  it("assesses a PR's redefinition of a glossary term against the target branch's definition", async () => {
    repo = createFixtureRepository(GOODWILL_HEAD);
    const { result } = await analyze(repo, (message) =>
      message.turn === 0
        ? { calls: glossaryReading("base"), result: { ...goodwillResult, ruleChanges: [] } }
        : { result: goodwillResult },
    );

    const brief = eve?.messages[0]?.message ?? "";
    expect(brief).toMatch(/target branch is the baseline/);
    expect(brief).toMatch(
      /GLOSSARY\.md \(glossary, required reading, changed by this PR: modified\)/,
    );
    expect(eve?.messages[1]?.message).toMatch(/GLOSSARY\.md \(modified\) but it is not assessed/);
    expect(result.ruleChanges).toEqual(goodwillResult.ruleChanges);
    expect(result.findings[0]?.source).toMatch(/GLOSSARY\.md \(target branch\)/);
    expect(result.inspection?.gaps).toEqual([]);
    expect(result.verdict).toBe("FAIL");
  });

  it("does not count reading the PR's own version of a changed glossary as reading the governing one", async () => {
    repo = createFixtureRepository(GOODWILL_HEAD);
    const { result } = await analyze(repo, () => ({
      calls: glossaryReading("head"),
      result: {
        ...goodwillResult,
        verdict: "PASS",
        findings: [],
        ruleChanges: [{ ...goodwillResult.ruleChanges[0], assessment: "clarifies" }],
      },
    }));

    expect(result.verdict).toBe("INCOMPLETE");
    expect(result.inspection?.gaps).toEqual([{ path: "GLOSSARY.md", reason: "not-inspected" }]);
  });

  it("discloses a linked requirement it cannot read and stays a general review, claiming no spec compliance", async () => {
    repo = createFixtureRepository();
    const request = {
      ...requestFor(repo),
      requirements: [{ kind: "link" as const, url: "https://www.notion.so/acme/spec-0123" }],
    };
    const { result } = await analyze(
      repo,
      () => ({ calls: thoroughReading(), result: failingResult }),
      { request },
    );

    expect(eve?.sessions).toEqual(["ses_1"]);
    expect(result.coverage).toEqual({ standards: "performed", spec: "unavailable" });
    expect(result.limitations.join("\n")).toMatch(/No linked requirement source could be read/);
    expect(result.limitations.join("\n")).toMatch(/R1 .*notion.*could not be read/i);
    expect(result.findings.every((finding) => finding.axis === "standards")).toBe(true);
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
    const missing = {
      ...request,
      pullRequest: {
        ...request.pullRequest,
        head: { ...request.pullRequest.head, sha: "f".repeat(40) },
      },
    };
    const { result, input } = await analyze(repo, () => ({ result: failingResult }), {
      request: missing,
    });

    expect(eve?.sessions).toEqual([]);
    expect(result.verdict).toBe("INCOMPLETE");
    expect(result.coverage.standards).toBe("not-performed");
    expect(result.limitations.join("\n")).toMatch(/f{40}/);
    expect(() => accepted(result, input)).not.toThrow();
  });

  it("stops for the operator only when repository access is not set up, and fails just the task when it is refused", async () => {
    repo = createFixtureRepository();
    for (const [error, kind, message] of [
      [
        new RepositoryAccessUnconfigured("GITHUB_BRIDGE_URL is not set"),
        "config",
        /GITHUB_BRIDGE_URL/,
      ],
      [
        new RepositoryAccessRefused(
          "GitHub bridge refused repository access (403: acme/web is not an enabled repository)",
        ),
        "access-refused",
        /acme\/web.*not an enabled repository/,
      ],
    ] as const) {
      root = mkdtempSync(join(tmpdir(), "review-workspace-"));
      const source: RepositorySource = {
        remote: async () => {
          throw error;
        },
      };
      const failure = await analyze(repo, () => ({ result: failingResult }), { source }).catch(
        (e: unknown) => e,
      );
      expect(failure).toBeInstanceOf(ReviewAnalysisError);
      expect((failure as ReviewAnalysisError).kind).toBe(kind);
      expect((failure as Error).message).toMatch(message);
      expect(eve?.sessions ?? []).toEqual([]);
      await eve?.close();
      eve = undefined;
    }
  });

  it("gives every fresh attempt its own session and context, carrying nothing from earlier attempts", async () => {
    repo = createFixtureRepository();
    await analyze(repo, () => ({ calls: thoroughReading(), result: failingResult }), {
      attemptId: "review-812-e1-a1",
    });
    await analyze(repo, () => ({ calls: thoroughReading(), result: failingResult }), {
      attemptId: "review-812-e1-a2",
    });

    expect(eve?.sessions).toEqual(["ses_1", "ses_2"]);
    const [first, second] = [eve?.messages[0], eve?.messages[1]];
    expect(second?.attempt).toBe("review-812-e1-a2");
    expect(second?.message).not.toContain(floatRefund.title);
    expect(second?.message.replaceAll("review-812-e1-a2", "")).toBe(
      first?.message.replaceAll("review-812-e1-a1", ""),
    );
  });

  it("reattaches a recovered attempt to its recorded session instead of starting another", async () => {
    repo = createFixtureRepository();
    await analyze(repo, () => ({ calls: thoroughReading(), result: failingResult }));
    const { result } = await analyze(
      repo,
      () => ({ calls: thoroughReading(), result: failingResult }),
      { resume: { sessions: ["ses_1"] } },
    );

    expect(eve?.sessions).toEqual(["ses_1"]);
    expect(result.verdict).toBe("FAIL");
    expect(result.sessions).toEqual(["ses_1"]);
  });
});

describe("general review when its Eve session fails or is recovered", () => {
  it("keeps reading a turn whose event stream ended before it settled", async () => {
    repo = createFixtureRepository();
    const { result } = await analyze(
      repo,
      () => ({ calls: thoroughReading(), result: failingResult }),
      { droppedStreams: 2 },
    );

    expect(eve?.sessions).toEqual(["ses_1"]);
    expect(result.verdict).toBe("FAIL");
    expect(
      eve?.requests.filter((r) => r.startsWith("GET /eve/v1/session/ses_1/stream")),
    ).toHaveLength(3);
  });

  it("fails rather than reporting when the Eve turn does not complete, naming its session but not the provider's words", async () => {
    repo = createFixtureRepository();
    const failure = await analyze(repo, () => ({
      outcome: "failed",
      error: { code: "model_error", message: "upstream 502" },
    })).catch((error: unknown) => error);

    expect(String(failure)).toMatch(/ses_1.*failed.*model_error/);
    expect(String(failure)).not.toContain("upstream 502");
    expect(failure).not.toBeInstanceOf(ReviewAnalysisError);
  });

  it("classifies a model provider login failure as auth, not as something to retry", async () => {
    repo = createFixtureRepository();
    const failure = await analyze(repo, () => ({
      outcome: "failed",
      error: { code: "model_call_failed", message: "401 Unauthorized: invalid api key" },
    })).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(ReviewAnalysisError);
    expect(failure).toMatchObject({ kind: "auth" });
    expect(String(failure)).not.toContain("invalid api key");
  });

  it("classifies an operator key Eve refuses as a configuration failure, without echoing it", async () => {
    repo = createFixtureRepository();
    const stale = join(mkdtempSync(join(tmpdir(), "eve-key-")), "eve-key");
    writeFileSync(stale, "stale-operator-key\n");
    const failure = await analyze(repo, () => ({ result: failingResult }), {
      keyFile: stale,
    }).catch((error: unknown) => error);

    expect(failure).toMatchObject({ kind: "config" });
    expect(String(failure)).not.toContain("stale-operator-key");
    expect(eve?.sessions).toEqual([]);
  });

  it("says the session is unavailable, without starting one, when Eve no longer has it", async () => {
    repo = createFixtureRepository();
    const failure = await analyze(repo, () => ({ result: failingResult }), {
      resume: { sessions: ["ses_gone"] },
    }).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(ReviewSessionUnavailable);
    expect(String(failure)).toMatch(/ses_gone/);
    expect(eve?.sessions).toEqual([]);
  });

  it("cancels the Eve turn when the attempt becomes obsolete, but not when the reviewer only stops", async () => {
    repo = createFixtureRepository();
    const run = async (why: "claim-lost" | "stopping", attemptId: string) => {
      const abort = new AbortController();
      const recorded: string[] = [];
      const analysis = analyze(repo, () => ({ result: failingResult }), {
        hang: true,
        attemptId,
        signal: abort.signal,
        recorded,
      }).catch(() => {});
      while (recorded.length === 0) await new Promise((resolve) => setTimeout(resolve, 10));
      abort.abort(new AttemptStopped(why, why));
      await analysis;
      await new Promise((resolve) => setTimeout(resolve, 50));
      return recorded[0];
    };

    const obsolete = await run("claim-lost", "review-819-e1-a1");
    const paused = await run("stopping", "review-820-e1-a1");

    expect(eve?.requests).toContain(`POST /eve/v1/session/${obsolete}/cancel`);
    expect(eve?.requests).not.toContain(`POST /eve/v1/session/${paused}/cancel`);
  });
});

describe("explainer pass", () => {
  const walkthrough = {
    changed:
      "refund() now takes dollars instead of cents, and the money rule is relaxed to allow it.",
    works:
      "```mermaid\nflowchart LR\n  Caller -->|dollars| refund -->|x 100| Cents\n```\nrefund() multiplies the dollar amount by 100.",
    risks: "Callers that still pass cents now refund 100 times too much.",
  };
  const explainerTurn = (message: ScriptedMessage): ScriptedTurn | null =>
    message.message.startsWith("Explainer pass")
      ? {
          calls: [
            { name: "list_changed_files", input: {} },
            { name: "read_diff", input: { path: "src/payments.ts" } },
          ],
          result: walkthrough,
        }
      : null;

  it("adds the explainer's walkthrough, from its own session, to the review report", async () => {
    repo = createFixtureRepository();
    const { result, recorded, input } = await analyze(
      repo,
      (message) =>
        explainerTurn(message) ?? {
          calls: thoroughReading(),
          result: { ...failingResult, summary: "Refunds become floating-point dollars." },
        },
      { explain: true },
    );
    const report = accepted(result, input);

    expect(report.walkthrough).toEqual(walkthrough);
    expect(report.summary).toBe("Refunds become floating-point dollars.");
    expect(report.verdict).toBe("FAIL");
    // The passes start in parallel, so the order of their sessions is not fixed.
    expect(recorded).toHaveLength(2);
    expect([...report.sessions].sort()).toEqual([...recorded].sort());
    const opening = eve?.messages.find((entry) => entry.message.startsWith("Explainer pass"));
    expect(opening?.message).not.toContain(floatRefund.title);
  });

  it("asks once for a walkthrough whose code fence is left open", async () => {
    repo = createFixtureRepository();
    let explainerTurns = 0;
    const { result, input } = await analyze(
      repo,
      (message) => {
        const explainer = explainerTurn(message);
        if (!explainer && !message.message.startsWith("The walkthrough was not accepted")) {
          return { calls: thoroughReading(), result: failingResult };
        }
        explainerTurns++;
        return explainerTurns === 1
          ? { result: { ...walkthrough, works: "```mermaid\nflowchart LR\n  A --> B" } }
          : { result: walkthrough };
      },
      { explain: true },
    );

    expect(explainerTurns).toBe(2);
    expect(accepted(result, input).walkthrough).toEqual(walkthrough);
  });

  it("still delivers the review when the explainer cannot finish", async () => {
    repo = createFixtureRepository();
    const { result, input } = await analyze(
      repo,
      (message) =>
        message.message.startsWith("Explainer pass") ||
        message.message.startsWith("The walkthrough was not accepted")
          ? { reply: "no structured walkthrough" }
          : { calls: thoroughReading(), result: failingResult },
      { explain: true },
    );
    const report = accepted(result, input);

    expect(report.walkthrough).toBeUndefined();
    expect(report.verdict).toBe("FAIL");
    expect(report.findings).toEqual([{ axis: "standards", ...floatRefund }]);
  });

  it("delivers the finished review without a walkthrough when the explainer hangs, cancelling its session after a short grace", async () => {
    repo = createFixtureRepository();
    const started = Date.now();
    const { result, input } = await analyze(
      repo,
      (message) =>
        message.message.startsWith("Explainer pass")
          ? { hang: true }
          : { calls: thoroughReading(), result: failingResult },
      // The attempt's own signal runs far longer: only the grace may end the wait.
      { explain: true, explainerGraceMs: 200, signal: AbortSignal.timeout(60_000) },
    );
    const report = accepted(result, input);

    expect(Date.now() - started).toBeLessThan(30_000);
    expect(report.walkthrough).toBeUndefined();
    expect(report.verdict).toBe("FAIL");
    const explainer = eve?.messages.find((entry) => entry.message.startsWith("Explainer pass"));
    expect(explainer).toBeDefined();
    expect(eve?.requests).toContain(`POST /eve/v1/session/${explainer?.sessionId}/cancel`);
    // Its session still belongs to the attempt, so the report traces it.
    expect(report.sessions).toContain(explainer?.sessionId);
  });
});
