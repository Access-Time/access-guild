import { createHash } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eveSessions } from "@access-guild/agent-runtime/eve-session";
import type { RequirementReference, ReviewRequest } from "@access-guild/contracts";
import { parseReviewReport, REVIEW_REPORT_SCHEMA } from "@access-guild/contracts/review-report";
import { type PublicPage, SourceUnavailable } from "@access-guild/repository-snapshot/public-page";
import type { GitHubReader, RepositorySource } from "@access-guild/repository-snapshot/workspace";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { reviewAnalysis } from "./review-analysis.ts";
import { repositoryWorkspace } from "./review-repository.ts";
import type { ReviewAnalysisInput, ReviewAnalysisResult } from "./review-worker.ts";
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

/** A head that keeps every project rule: refunds stay validated integer cents, with a 60-day window. */
const RULE_ABIDING_HEAD = {
  "src/payments.ts":
    'export const REFUND_WINDOW_DAYS = 60;\nexport function refund(amountCents: number, ageDays: number): number {\n  if (!Number.isInteger(amountCents) || amountCents <= 0) throw new Error("invalid amount");\n  if (ageDays > REFUND_WINDOW_DAYS) throw new Error("refund window passed");\n  return amountCents;\n}\n',
};

const ISSUE = {
  title: "Refund window",
  body: "## Requirements\n\n1. Refunds are refused more than **30 days** after capture.\n2. Partial refunds are supported.\n3. (Later) Refunds can be scheduled.",
  state: "open",
  updatedAt: "2026-11-20T09:00:00Z",
  comments: [
    { author: "pm", body: "Scheduling is a later phase.", createdAt: "2026-11-21T09:00:00Z" },
  ],
};

const WINDOW_QUOTE = "Refunds are refused more than 30 days after capture.";

let root: string;
let eve: ScriptedEve | undefined;
let repo: FixtureRepository;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "spec-review-"));
});

afterEach(async () => {
  await eve?.close();
  eve = undefined;
});

function requestWith(
  fixture: FixtureRepository,
  requirements: RequirementReference[],
): ReviewRequest {
  const base = reviewRequest({ head: fixture.headSha, number: 12 });
  return {
    ...base,
    pullRequest: {
      ...base.pullRequest,
      base: { sha: fixture.baseSha, ref: "main" },
      checkoutRef: "refs/pull/12/head",
    },
    requirements,
  };
}

const ISSUE_7: RequirementReference = {
  kind: "issue",
  repository: "acme/web",
  number: 7,
  url: "https://github.com/acme/web/issues/7",
};

/** GitHub content of acme/web as the repository access grant reads it. */
function githubDouble(overrides: Partial<GitHubReader> = {}): GitHubReader & { reads: string[] } {
  const reads: string[] = [];
  return {
    reads,
    repository: "acme/web",
    async pullRequest(number) {
      reads.push(`pull ${number}`);
      return { title: "Refund window", body: "Closes #7.", updatedAt: "2026-11-22T09:00:00Z" };
    },
    async issue(number) {
      reads.push(`issue ${number}`);
      if (number !== 7) throw new SourceUnavailable(`GitHub has no such issue ${number}`);
      return ISSUE;
    },
    async file(path, ref) {
      reads.push(`file ${path}@${ref}`);
      throw new SourceUnavailable(`no ${path}`);
    },
    ...overrides,
  };
}

const sourceWith = (fixture: FixtureRepository, github?: GitHubReader): RepositorySource => ({
  async remote() {
    return { url: fixture.gitDir, allowFile: true };
  },
  async ci() {
    return { ci: null, unavailable: "No CI in the fixture." };
  },
  ...(github ? { github } : {}),
});

type Pass = "standards" | "spec" | "synthesis";

/** Which pass a turn serves, from the structured result it is asked for. */
function passOf(message: ScriptedMessage): Pass {
  const properties = (message.outputSchema as { properties?: Record<string, unknown> } | undefined)
    ?.properties;
  if (properties && "merges" in properties) return "synthesis";
  if (properties && "sources" in properties) return "spec";
  return "standards";
}

const readCode = [
  { name: "list_changed_files", input: {} },
  { name: "list_project_rules", input: {} },
  ...["src/payments.ts", "secret-link"].map((path) => ({ name: "read_diff", input: { path } })),
  ...["AGENTS.md", "CODING_STANDARDS.md", "GLOSSARY.md"].map((path) => ({
    name: "read_snapshot_file",
    input: { path, side: "base" },
  })),
];

const readRequirements = (...ids: string[]) =>
  ids.map((id) => ({ name: "read_requirement_source", input: { id } }));

const standardsPass = {
  verdict: "PASS",
  confidence: { score: 4, rationale: "Validation and integer cents are kept." },
  explanation: "Adds a refund window check of 60 days.",
  findings: [],
  ruleChanges: [],
  limitations: [],
};

const windowMiss = {
  severity: "blocking",
  title: "Refund window is 60 days, the requirement says 30",
  detail: "REFUND_WINDOW_DAYS is 60, so refunds 31-60 days after capture are accepted.",
  location: { path: "src/payments.ts", line: 1 },
  requirement: { source: "R1", quote: WINDOW_QUOTE },
};

const specFail = {
  verdict: "FAIL",
  confidence: { score: 4, rationale: "The window constant contradicts R1 directly." },
  scope:
    "The PR closes acme/web#7; its refund window requirement is in scope. Scheduling is a later phase.",
  sources: [{ id: "R1", assessment: "applied", detail: "States the refund window." }],
  findings: [windowMiss],
  limitations: [],
};

const synthesis = {
  explanation: "Adds a 60-day refund window to refund(); the linked issue asks for 30 days.",
  confidence: { score: 4, rationale: "Both passes read the whole change; one clear miss." },
  merges: [],
  contradictions: [],
  limitations: [],
};

async function analyze(
  fixture: FixtureRepository,
  script: Record<Pass, (message: ScriptedMessage) => ScriptedTurn>,
  options: {
    request?: ReviewRequest;
    github?: GitHubReader;
    pages?: Record<string, PublicPage | SourceUnavailable>;
    resume?: { sessions: string[] };
    attemptId?: string;
  } = {},
): Promise<{ result: ReviewAnalysisResult; input: ReviewAnalysisInput; recorded: string[] }> {
  eve ??= await startScriptedEve(root, (message) => script[passOf(message)](message));
  const fetched: string[] = [];
  const analysis = reviewAnalysis({
    sessions: eveSessions({ baseUrl: eve.url, keyFile: eve.keyFile, agent: "reviewer" }),
    workspace: repositoryWorkspace(root),
    sourceFor: () => sourceWith(fixture, options.github ?? githubDouble()),
    // The explainer pass has its own tests (review-analysis.test.ts); these count review sessions.
    explain: false,
    fetchPage: async (url) => {
      fetched.push(url);
      const page = options.pages?.[url];
      if (!page) throw new SourceUnavailable("unreachable (test)");
      if (page instanceof SourceUnavailable) throw page;
      return page;
    },
  });
  const recorded: string[] = [];
  const input: ReviewAnalysisInput = {
    request: options.request ?? requestWith(fixture, [ISSUE_7]),
    taskId: "812",
    attemptId: options.attemptId ?? "review-812-e1-a1",
    signal: AbortSignal.timeout(30_000),
    recordSession: (sessionId) => recorded.push(sessionId),
    ...(options.resume ? { resume: options.resume } : {}),
  };
  return { result: await analysis(input), input, recorded };
}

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

const messagesOf = (pass: Pass) => (eve?.messages ?? []).filter((m) => passOf(m) === pass);

describe("review against linked requirements", () => {
  it("keeps a Standards PASS and a Spec FAIL distinct over the same snapshot, recording what informed it", async () => {
    repo = createFixtureRepository(RULE_ABIDING_HEAD);
    const github = githubDouble();
    const { result, input, recorded } = await analyze(
      repo,
      {
        standards: () => ({ calls: readCode, result: standardsPass }),
        spec: () => ({ calls: [...readRequirements("PR", "R1"), ...readCode], result: specFail }),
        synthesis: () => ({ result: synthesis }),
      },
      { github },
    );
    const report = accepted(result, input);

    expect(report.verdict).toBe("FAIL");
    expect(report.coverage).toEqual({ standards: "performed", spec: "performed" });
    expect(report.assessments).toEqual({
      standards: { verdict: "PASS", rationale: standardsPass.confidence.rationale },
      spec: { verdict: "FAIL", rationale: specFail.confidence.rationale },
    });
    expect(report.findings).toEqual([
      {
        axis: "spec",
        severity: "blocking",
        title: windowMiss.title,
        detail: windowMiss.detail,
        location: windowMiss.location,
        source: `R1 (${ISSUE_7.url}): "${WINDOW_QUOTE}"`,
        requirement: windowMiss.requirement,
      },
    ]);
    expect(report.explanation).toBe(synthesis.explanation);
    expect(report.confidence).toEqual(synthesis.confidence);

    const [r1] = report.specification?.sources ?? [];
    expect(r1).toMatchObject({
      id: "R1",
      kind: "issue",
      url: ISSUE_7.url,
      status: "retrieved",
      read: "complete",
      assessment: { use: "applied", detail: "States the refund window." },
    });
    expect(r1?.version?.revision).toMatch(/updated 2026-11-20T09:00:00Z.*1 comment/);
    expect(r1?.version?.title).toBe("Refund window");
    expect(report.specification?.scope).toBe(specFail.scope);
    expect(report.specification?.description).toMatchObject({
      status: "retrieved",
      version: { updatedAt: "2026-11-22T09:00:00Z" },
    });
    expect(github.reads).toEqual(expect.arrayContaining(["issue 7", "pull 12"]));

    // Three fresh sessions of the attempt: Standards and Spec, then synthesis.
    expect(recorded).toHaveLength(3);
    expect(new Set(recorded).size).toBe(3);
    expect([...report.sessions].sort()).toEqual([...recorded].sort());
    const [standards] = messagesOf("standards");
    const [spec] = messagesOf("spec");
    for (const opening of [standards, spec]) {
      expect(opening?.attempt).toBe("review-812-e1-a1");
      expect(opening?.message).toContain(repo.headSha);
      expect(opening?.message).toContain(repo.baseSha);
    }
    expect(spec?.message).toMatch(/R1/);
    expect(standards?.message).not.toContain("Refunds are refused");
  });

  it("keeps a Spec PASS and a Standards FAIL distinct, with the weakened rule still assessed", async () => {
    repo = createFixtureRepository();
    const floatRefund = {
      severity: "blocking",
      title: "Refund amounts become floating-point dollars",
      detail: "refund() multiplies a dollar float by 100.",
      location: { path: "src/payments.ts", line: 4 },
      source: "CODING_STANDARDS.md (target branch): Money is integer cents.",
    };
    const { result, input } = await analyze(repo, {
      standards: () => ({
        calls: readCode,
        result: {
          ...standardsPass,
          verdict: "FAIL",
          findings: [floatRefund],
          ruleChanges: [
            {
              path: "CODING_STANDARDS.md",
              change: "modified",
              assessment: "weakens",
              detail: "Allows float dollars.",
            },
          ],
        },
      }),
      spec: () => ({
        calls: [...readRequirements("R1"), ...readCode],
        result: { ...specFail, verdict: "PASS", findings: [] },
      }),
      synthesis: () => ({ result: synthesis }),
    });
    const report = accepted(result, input);

    expect(report.verdict).toBe("FAIL");
    expect(report.assessments?.standards?.verdict).toBe("FAIL");
    expect(report.assessments?.spec?.verdict).toBe("PASS");
    expect(report.findings.map((f) => f.axis)).toEqual(["standards"]);
    expect(report.ruleChanges?.[0]?.assessment).toBe("weakens");
  });

  it("merges an equivalent finding from the other pass keeping both citations, and discloses contradictions", async () => {
    repo = createFixtureRepository(RULE_ABIDING_HEAD);
    const magic = {
      severity: "blocking",
      title: "Refund window of 60 days contradicts the agreed policy",
      detail: "The window constant is 60.",
      location: { path: "src/payments.ts", line: 1 },
      source: "GLOSSARY.md: Refund",
    };
    const { result, input } = await analyze(repo, {
      standards: () => ({
        calls: readCode,
        result: { ...standardsPass, verdict: "FAIL", findings: [magic] },
      }),
      spec: () => ({ calls: [...readRequirements("R1"), ...readCode], result: specFail }),
      synthesis: (message) => {
        expect(message.message).toMatch(/S1/);
        expect(message.message).toMatch(/P1/);
        return {
          result: {
            ...synthesis,
            merges: [{ keep: "P1", duplicates: ["S1"], detail: "Same 60-day constant." }],
            contradictions: [
              {
                findings: ["P1"],
                detail: "The PR description says 60 days was agreed; R1 says 30.",
                resolution: "unresolved",
              },
            ],
          },
        };
      },
    });
    const report = accepted(result, input);

    expect(report.findings).toHaveLength(1);
    expect(report.findings[0]).toMatchObject({
      axis: "spec",
      severity: "blocking",
      requirement: windowMiss.requirement,
      merged: [
        { axis: "standards", severity: "blocking", title: magic.title, source: magic.source },
      ],
    });
    expect(report.assessments?.standards?.verdict).toBe("FAIL");
    expect(report.contradictions).toEqual([
      {
        findings: [windowMiss.title],
        detail: "The PR description says 60 days was agreed; R1 says 30.",
        resolution: "unresolved",
      },
    ]);
    expect(report.limitations.join("\n")).toMatch(/Unresolved.*60 days was agreed/);
  });

  it("never lets synthesis fold a blocking finding into a note, asking once to correct it", async () => {
    repo = createFixtureRepository(RULE_ABIDING_HEAD);
    const note = {
      severity: "note",
      title: "Name the window constant's unit",
      detail: "Days is implied.",
      location: { path: "src/payments.ts", line: 1 },
    };
    const { result } = await analyze(repo, {
      standards: () => ({ calls: readCode, result: { ...standardsPass, findings: [note] } }),
      spec: () => ({ calls: [...readRequirements("R1"), ...readCode], result: specFail }),
      synthesis: (message) =>
        message.turn === 0
          ? { result: { ...synthesis, merges: [{ keep: "S1", duplicates: ["P1"] }] } }
          : { result: synthesis },
    });

    expect(messagesOf("synthesis")[1]?.message).toMatch(/blocking.*P1.*note|P1.*blocking/);
    expect(result.findings.map((f) => [f.axis, f.severity])).toEqual([
      ["standards", "note"],
      ["spec", "blocking"],
    ]);
  });

  it("asks the Spec pass once to correct a requirement quote its source does not contain", async () => {
    repo = createFixtureRepository(RULE_ABIDING_HEAD);
    const invented = {
      ...windowMiss,
      requirement: { source: "R1", quote: "Refunds are refused after 14 days." },
    };
    const { result } = await analyze(repo, {
      standards: () => ({ calls: readCode, result: standardsPass }),
      spec: (message) =>
        message.turn === 0
          ? {
              calls: [...readRequirements("R1"), ...readCode],
              result: { ...specFail, findings: [invented] },
            }
          : { result: specFail },
      synthesis: () => ({ result: synthesis }),
    });

    expect(messagesOf("spec")[1]?.message).toMatch(/14 days.*R1|R1.*14 days/);
    expect(result.findings[0]?.requirement).toEqual(windowMiss.requirement);
  });

  it("requires the Spec pass to assess every source it was given", async () => {
    repo = createFixtureRepository(RULE_ABIDING_HEAD);
    const { result } = await analyze(repo, {
      standards: () => ({ calls: readCode, result: standardsPass }),
      spec: (message) =>
        message.turn === 0
          ? {
              calls: [...readRequirements("R1"), ...readCode],
              result: { ...specFail, sources: [] },
            }
          : { result: specFail },
      synthesis: () => ({ result: synthesis }),
    });

    expect(messagesOf("spec")[1]?.message).toMatch(/R1.*not assessed|assess.*R1/);
    expect(result.coverage.spec).toBe("performed");
  });

  it("skips the Spec pass and discloses every source when none can be read, inventing nothing", async () => {
    repo = createFixtureRepository(RULE_ABIDING_HEAD);
    const request = requestWith(repo, [
      {
        kind: "issue",
        repository: "acme/other",
        number: 3,
        url: "https://github.com/acme/other/issues/3",
      },
      { kind: "link", url: "https://www.notion.so/acme/Refund-spec-0123" },
      { kind: "link", url: "https://docs.example.org/gone.md" },
    ]);
    const github = githubDouble();
    const { result, input, recorded } = await analyze(
      repo,
      {
        standards: () => ({ calls: readCode, result: standardsPass }),
        spec: () => {
          throw new Error("no Spec pass without a readable source");
        },
        synthesis: () => {
          throw new Error("no synthesis without a Spec pass");
        },
      },
      {
        request,
        github,
        pages: { "https://docs.example.org/gone.md": new SourceUnavailable("answered HTTP 404") },
      },
    );
    const report = accepted(result, input);

    expect(recorded).toHaveLength(1);
    expect(report.verdict).toBe("PASS");
    expect(report.coverage).toEqual({ standards: "performed", spec: "unavailable" });
    expect(report.specification?.sources).toEqual([
      expect.objectContaining({
        id: "R1",
        status: "inaccessible",
        detail: expect.stringMatching(/acme\/other.*outside|outside.*acme\/web/),
      }),
      expect.objectContaining({
        id: "R2",
        status: "inaccessible",
        detail: expect.stringMatching(/Notion.*integration/),
      }),
      expect.objectContaining({
        id: "R3",
        status: "inaccessible",
        detail: expect.stringMatching(/404/),
      }),
    ]);
    expect(report.specification?.sources.some((source) => source.version)).toBe(false);
    expect(github.reads).toEqual([]);
    const limits = report.limitations.join("\n");
    expect(limits).toMatch(/general review/i);
    for (const id of ["R1", "R2", "R3"]) expect(limits).toContain(id);
  });

  it("does not treat a linked page that states no requirements as a specification", async () => {
    repo = createFixtureRepository(RULE_ABIDING_HEAD);
    const blog = "https://blog.example.org/why-we-refund";
    const request = requestWith(repo, [{ kind: "link", url: blog }]);
    const { result, input, recorded } = await analyze(
      repo,
      {
        standards: () => ({ calls: readCode, result: standardsPass }),
        spec: () => ({
          calls: readRequirements("PR", "R1"),
          result: {
            ...specFail,
            verdict: "PASS",
            scope: "No requirements apply.",
            sources: [{ id: "R1", assessment: "not-requirements", detail: "A marketing post." }],
            findings: [],
          },
        }),
        synthesis: () => {
          throw new Error("no synthesis without applied requirements");
        },
      },
      {
        request,
        pages: {
          [blog]: {
            url: blog,
            text: "We love our customers.",
            bytes: 22,
            truncated: false,
            title: "Why we refund",
          },
        },
      },
    );
    const report = accepted(result, input);

    expect(recorded).toHaveLength(2);
    expect(report.coverage.spec).toBe("unavailable");
    expect(report.assessments?.spec).toBeUndefined();
    expect(report.specification?.sources[0]).toMatchObject({
      status: "retrieved",
      assessment: { use: "not-requirements" },
      version: {
        sha256: createHash("sha256").update("We love our customers.").digest("hex"),
        title: "Why we refund",
      },
    });
    expect(report.limitations.join("\n")).toMatch(/R1.*not-requirements|no requirements/i);
  });

  it("discloses sources judged conflicting or ambiguous without reviewing against them or inventing their content", async () => {
    repo = createFixtureRepository(RULE_ABIDING_HEAD);
    const policy = "https://docs.example.org/refund-policy.md";
    const notes = "https://docs.example.org/refund-notes.md";
    const request = requestWith(repo, [
      ISSUE_7,
      { kind: "link", url: policy },
      { kind: "link", url: notes },
    ]);
    const { result, input, recorded } = await analyze(
      repo,
      {
        standards: () => ({ calls: readCode, result: standardsPass }),
        spec: () => ({
          calls: [...readRequirements("PR", "R1", "R2", "R3"), ...readCode],
          result: {
            verdict: "PASS",
            confidence: { score: 3, rationale: "No source states the window unambiguously." },
            scope: "The refund window; R1 and R2 disagree on it, R3 does not decide it.",
            sources: [
              { id: "R1", assessment: "conflicting", detail: "Says 30 days; R2 says 45 days." },
              { id: "R2", assessment: "conflicting", detail: "Says 45 days; R1 says 30 days." },
              { id: "R3", assessment: "ambiguous", detail: "Says refunds should be 'timely'." },
            ],
            findings: [],
            limitations: [],
          },
        }),
        synthesis: () => {
          throw new Error("no synthesis without an applied source");
        },
      },
      {
        request,
        pages: {
          [policy]: {
            url: policy,
            text: "Refunds are accepted up to 45 days after capture.",
            bytes: 50,
            truncated: false,
          },
          [notes]: {
            url: notes,
            text: "Refunds should be handled in a timely way.",
            bytes: 42,
            truncated: false,
          },
        },
      },
    );
    const report = accepted(result, input);

    expect(recorded).toHaveLength(2);
    expect(report.verdict).toBe("PASS");
    expect(report.coverage).toEqual({ standards: "performed", spec: "unavailable" });
    expect(report.assessments?.spec).toBeUndefined();
    expect(report.findings.filter((finding) => finding.axis === "spec")).toEqual([]);
    expect(report.specification?.scope).toBeUndefined();
    expect(
      report.specification?.sources.map((source) => [
        source.id,
        source.status,
        source.assessment?.use,
      ]),
    ).toEqual([
      ["R1", "retrieved", "conflicting"],
      ["R2", "retrieved", "conflicting"],
      ["R3", "retrieved", "ambiguous"],
    ]);
    const limits = report.limitations.join("\n");
    expect(limits).toMatch(/no spec compliance is claimed/);
    expect(limits).toMatch(/R1 .*\(conflicting\): Says 30 days/);
    expect(limits).toMatch(/R2 .*\(conflicting\): Says 45 days/);
    expect(limits).toMatch(/R3 .*\(ambiguous\)/);
  });

  it("asks the Spec pass once to drop a finding that cites a source it judged ambiguous, keeping none from it", async () => {
    repo = createFixtureRepository(RULE_ABIDING_HEAD);
    const ambiguousSpec = {
      ...specFail,
      verdict: "PASS",
      scope: "The refund window, which R1 states but its comments put in doubt.",
      sources: [{ id: "R1", assessment: "ambiguous", detail: "Comments dispute the window." }],
      findings: [],
    };
    const { result } = await analyze(repo, {
      standards: () => ({ calls: readCode, result: standardsPass }),
      spec: (message) => ({
        calls: [...readRequirements("PR", "R1"), ...readCode],
        result:
          message.turn === 0
            ? { ...ambiguousSpec, verdict: "FAIL", findings: [windowMiss] }
            : ambiguousSpec,
      }),
      synthesis: () => {
        throw new Error("no synthesis without an applied source");
      },
    });

    expect(messagesOf("spec")).toHaveLength(2);
    expect(messagesOf("spec")[1]?.message).toMatch(/cites R1, which you assessed as ambiguous/);
    expect(result.findings.filter((finding) => finding.axis === "spec")).toEqual([]);
    expect(result.coverage.spec).toBe("unavailable");
    expect(result.specification?.sources[0]?.assessment?.use).toBe("ambiguous");
  });

  it("reports INCOMPLETE, not PASS, when an applied requirement source was truncated", async () => {
    repo = createFixtureRepository(RULE_ABIDING_HEAD);
    const spec = "https://docs.example.org/spec.md";
    const { result, input } = await analyze(
      repo,
      {
        standards: () => ({ calls: readCode, result: standardsPass }),
        spec: () => ({
          calls: [...readRequirements("R1"), ...readCode],
          result: { ...specFail, verdict: "PASS", findings: [] },
        }),
        synthesis: () => ({ result: synthesis }),
      },
      {
        request: requestWith(repo, [{ kind: "link", url: spec }]),
        pages: {
          [spec]: {
            url: spec,
            text: `# Spec\n\n${WINDOW_QUOTE}\n`,
            bytes: 262_144,
            truncated: true,
          },
        },
      },
    );
    const report = accepted(result, input);

    expect(report.verdict).toBe("INCOMPLETE");
    expect(report.assessments?.spec?.verdict).toBe("INCOMPLETE");
    expect(report.specification?.sources[0]?.version?.truncated).toBe(true);
    expect(report.limitations.join("\n")).toMatch(/R1.*truncated/);
  });

  it("reattaches each pass of a recovered attempt to its own recorded session", async () => {
    repo = createFixtureRepository(RULE_ABIDING_HEAD);
    const script = {
      standards: () => ({ calls: readCode, result: standardsPass }),
      spec: () => ({ calls: [...readRequirements("R1"), ...readCode], result: specFail }),
      synthesis: () => ({ result: synthesis }),
    };
    const first = await analyze(repo, script);
    const again = await analyze(repo, script, { resume: { sessions: first.recorded } });

    expect(eve?.sessions).toHaveLength(3);
    expect(again.result.sessions).toEqual(first.result.sessions);
    expect(again.result.verdict).toBe("FAIL");
  });

  it("reads linked GitHub files and issues only through the grant, and no other GitHub content", async () => {
    repo = createFixtureRepository(RULE_ABIDING_HEAD);
    const github = githubDouble({
      async file(path, ref) {
        github.reads.push(`file ${path}@${ref}`);
        if (ref === "feature/refunds" && path === "docs/specs/refunds.md") {
          return { content: Buffer.from(`# Refunds\n\n${WINDOW_QUOTE}\n`), sha: "c".repeat(40) };
        }
        throw new SourceUnavailable(`GitHub has no such content (404)`);
      },
    });
    const request = requestWith(repo, [
      {
        kind: "link",
        url: "https://github.com/acme/web/blob/feature/refunds/docs/specs/refunds.md",
      },
      { kind: "link", url: "https://github.com/acme/web/issues/7" },
      { kind: "link", url: "https://github.com/acme/other/blob/main/spec.md" },
      { kind: "link", url: "https://github.com/acme/web/wiki/Refunds" },
    ]);
    const { result } = await analyze(
      repo,
      {
        standards: () => ({ calls: readCode, result: standardsPass }),
        spec: () => ({
          calls: [...readRequirements("R1", "R2"), ...readCode],
          result: {
            ...specFail,
            sources: [
              { id: "R1", assessment: "applied", detail: "The refund spec." },
              { id: "R2", assessment: "context-only", detail: "The tracking issue." },
            ],
          },
        }),
        synthesis: () => ({ result: synthesis }),
      },
      { request, github },
    );

    const [r1, r2, r3, r4] = result.specification?.sources ?? [];
    expect(r1).toMatchObject({ status: "retrieved", read: "complete" });
    expect(r1?.version?.revision).toBe(
      `blob ${"c".repeat(40)} of docs/specs/refunds.md at feature/refunds`,
    );
    expect(r2).toMatchObject({ status: "retrieved", kind: "link" });
    expect(r2?.version?.title).toBe("Refund window");
    expect(r3).toMatchObject({
      status: "inaccessible",
      detail: expect.stringMatching(/acme\/other.*outside/),
    });
    expect(r4).toMatchObject({ status: "inaccessible", detail: expect.stringMatching(/wiki/) });
    expect(github.reads).toEqual([
      "file refunds/docs/specs/refunds.md@feature",
      "file docs/specs/refunds.md@feature/refunds",
      "issue 7",
      "pull 12",
    ]);
    expect(result.findings[0]?.requirement?.source).toBe("R1");
  });

  it("discloses a GitHub link with malformed percent-encoding as unreadable and still fetches such a public page", async () => {
    repo = createFixtureRepository(RULE_ABIDING_HEAD);
    const github = githubDouble();
    const rollout = "https://docs.example.org/rollout-100%/plan";
    const request = requestWith(repo, [
      { kind: "link", url: "https://github.com/acme/web/blob/main/docs/100%/spec.md" },
      { kind: "link", url: rollout },
    ]);
    const { result } = await analyze(
      repo,
      {
        standards: () => ({ calls: readCode, result: standardsPass }),
        spec: () => ({
          calls: readRequirements("PR", "R2"),
          result: {
            ...specFail,
            verdict: "PASS",
            scope: "No requirements apply.",
            sources: [{ id: "R2", assessment: "not-requirements", detail: "A rollout plan." }],
            findings: [],
          },
        }),
        synthesis: () => {
          throw new Error("no synthesis without applied requirements");
        },
      },
      {
        request,
        github,
        pages: {
          [rollout]: { url: rollout, text: "Roll out to everyone.", bytes: 21, truncated: false },
        },
      },
    );

    const [r1, r2] = result.specification?.sources ?? [];
    expect(r1).toMatchObject({
      status: "inaccessible",
      detail: expect.stringMatching(/percent-encoding/),
    });
    expect(r2).toMatchObject({ status: "retrieved", assessment: { use: "not-requirements" } });
    expect(github.reads).not.toContainEqual(expect.stringMatching(/^file/));
    expect(result.limitations.join("\n")).toContain("R1");
  });

  it("retries a GitHub read that failed transiently once, then discloses it rather than failing the review", async () => {
    repo = createFixtureRepository(RULE_ABIDING_HEAD);
    let tries = 0;
    const github = githubDouble({
      async issue() {
        tries++;
        throw new Error("GitHub answered 502");
      },
    });
    const { result } = await analyze(
      repo,
      {
        standards: () => ({ calls: readCode, result: standardsPass }),
        spec: () => {
          throw new Error("nothing to review against");
        },
        synthesis: () => {
          throw new Error("no synthesis");
        },
      },
      { github },
    );

    expect(tries).toBe(2);
    expect(result.coverage.spec).toBe("unavailable");
    expect(result.specification?.sources[0]).toMatchObject({
      status: "inaccessible",
      detail: expect.stringMatching(/did not answer.*502/),
    });
  });

  it("uses the pass's one correction when a turn ends without its structured result", async () => {
    repo = createFixtureRepository(RULE_ABIDING_HEAD);
    const { result } = await analyze(repo, {
      standards: () => ({ calls: readCode, result: standardsPass }),
      spec: () => ({ calls: [...readRequirements("R1"), ...readCode], result: specFail }),
      synthesis: (message) =>
        message.turn === 0
          ? {
              outcome: "failed",
              error: {
                code: "OUTPUT_SCHEMA_NOT_FULFILLED",
                message: "The agent could not produce a result matching the requested schema.",
              },
            }
          : { result: synthesis },
    });

    expect(messagesOf("synthesis")).toHaveLength(2);
    expect(messagesOf("synthesis")[1]?.message).toMatch(/structured/);
    expect(result.explanation).toBe(synthesis.explanation);
  });
});
