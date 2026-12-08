import { createHash } from "node:crypto";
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
import { agentAttempt } from "@access-guild/agent-worker";
import type { AttemptInput } from "@access-guild/agent-worker/attempt";
import { pullRequestTaskRequest } from "@access-guild/agent-worker/testing/pull-request-task-request";
import { parseReviewReport, REVIEW_REPORT_SCHEMA } from "@access-guild/contracts/review-report";
import type { RequirementReference } from "@access-guild/contracts/subjects/github-pull-request";
import { type PublicPage, SourceUnavailable } from "@access-guild/repository/public-page";
import type { PullRequestTaskRequest } from "@access-guild/repository/pull-request-task";
import type { GitHubReader, RepositorySource } from "@access-guild/repository/repository-workspace";
import { snapshotTools } from "@access-guild/repository/snapshot-tools";
import {
  createFixtureRepository,
  type FixtureRepository,
} from "@access-guild/repository/testing/fixture-repository";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ReviewReportFields } from "./report-checks.ts";
import { reviewer, reviewWorkspace } from "./reviewer.ts";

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
): PullRequestTaskRequest {
  return pullRequestTaskRequest({
    head: fixture.headSha,
    baseSha: fixture.baseSha,
    number: 12,
    requirements,
  });
}

const ISSUE_7: RequirementReference = {
  kind: "issue",
  repository: "acme/web",
  number: 7,
  url: "https://github.com/acme/web/issues/7",
};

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

const readCode = [
  { name: "list_changed_files", input: {} },
  { name: "list_project_rules", input: {} },
  ...["src/payments.ts", "secret-link"].map((path) => ({ name: "read_diff", input: { path } })),
  ...["AGENTS.md", "CODING_STANDARDS.md", "GLOSSARY.md"].map((path) => ({
    name: "read_snapshot_file",
    input: { path, side: "base" },
  })),
].map((call) => ({ ...call, agent: "standards" as const }));

const readRequirements = (...ids: string[]) =>
  ids.map((id) => ({ name: "read_requirement_source", input: { id }, agent: "spec" as const }));

const windowMiss = {
  axis: "spec",
  severity: "blocking",
  title: "Refund window is 60 days, the requirement says 30",
  detail: "REFUND_WINDOW_DAYS is 60, so refunds 31-60 days after capture are accepted.",
  location: { path: "src/payments.ts", line: 1 },
  requirement: { source: "R1", quote: WINDOW_QUOTE },
};

const SCOPE =
  "The PR closes acme/web#7; its refund window requirement is in scope. Scheduling is a later phase.";

const specFail = {
  depth: "full",
  verdict: "FAIL",
  confidence: { score: 2, rationale: "The window constant contradicts R1 directly." },
  explanation: "Adds a 60-day refund window to refund(); the linked issue asks for 30 days.",
  findings: [windowMiss],
  ruleChanges: [],
  specification: {
    scope: SCOPE,
    sources: [{ id: "R1", assessment: "applied", detail: "States the refund window." }],
  },
  assessments: {
    standards: { verdict: "PASS", rationale: "Validation and integer cents are kept." },
    spec: { verdict: "FAIL", rationale: "The window constant contradicts R1 directly." },
  },
  limitations: [],
};

const specPass = {
  ...specFail,
  verdict: "PASS",
  confidence: { score: 4, rationale: "The window matches R1." },
  findings: [],
  assessments: {
    standards: specFail.assessments.standards,
    spec: { verdict: "PASS", rationale: "The window matches." },
  },
};

const generalPass = {
  depth: "full",
  verdict: "PASS",
  confidence: { score: 4, rationale: "Validation and integer cents are kept." },
  explanation: "Adds a refund window check of 60 days.",
  findings: [],
  ruleChanges: [],
  assessments: {
    standards: { verdict: "PASS", rationale: "Validation and integer cents are kept." },
  },
  limitations: [],
};

async function analyze(
  fixture: FixtureRepository,
  script: (message: ScriptedMessage) => ScriptedTurn,
  options: {
    request?: PullRequestTaskRequest;
    github?: GitHubReader;
    pages?: Record<string, PublicPage | SourceUnavailable>;
    attemptId?: string;
  } = {},
): Promise<{
  result: ReviewReportFields;
  input: AttemptInput<PullRequestTaskRequest>;
  recorded: string[];
}> {
  eve ??= await startScriptedEve(snapshotTools(root), "reviewer", script);
  const analysis = agentAttempt(reviewer, {
    sessions: eveSessions({ baseUrl: eve.url, keyFile: eve.keyFile, agent: "reviewer" }),
    workspace: reviewWorkspace.at({
      root,
      sourceFor: () => sourceWith(fixture, options.github ?? githubDouble()),
      fetchPage: async (url) => {
        const page = options.pages?.[url];
        if (!page) throw new SourceUnavailable("unreachable (test)");
        if (page instanceof SourceUnavailable) throw page;
        return page;
      },
    }),
  });
  const recorded: string[] = [];
  const input: AttemptInput<PullRequestTaskRequest> = {
    request: options.request ?? requestWith(fixture, [ISSUE_7]),
    taskId: "812",
    epoch: 1,
    attemptId: options.attemptId ?? "review-812-e1-a1",
    signal: AbortSignal.timeout(30_000),
    recordSession: (sessionId) => recorded.push(sessionId),
  };
  return { result: await analysis(input), input, recorded };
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

const firstThen =
  (first: ScriptedTurn, corrected: unknown) =>
  (message: ScriptedMessage): ScriptedTurn =>
    message.turn === 0 ? first : { result: corrected };

describe("review against linked requirements", () => {
  it("keeps a standards PASS and a spec FAIL distinct in one report, recording what informed it", async () => {
    repo = createFixtureRepository(RULE_ABIDING_HEAD);
    const github = githubDouble();
    const { result, input, recorded } = await analyze(
      repo,
      () => ({ calls: [...readCode, ...readRequirements("PR", "R1")], result: specFail }),
      { github },
    );
    const report = accepted(result, input);

    expect(report.verdict).toBe("FAIL");
    expect(report.coverage).toEqual({ standards: "performed", spec: "performed" });
    expect(report.assessments).toEqual(specFail.assessments);
    expect(report.findings).toEqual([
      { ...windowMiss, source: `R1 (${ISSUE_7.url}): "${WINDOW_QUOTE}"` },
    ]);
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
    expect(report.specification?.scope).toBe(SCOPE);
    expect(report.specification?.description).toMatchObject({
      status: "retrieved",
      version: { updatedAt: "2026-11-22T09:00:00Z" },
    });
    expect(github.reads).toEqual(expect.arrayContaining(["issue 7", "pull 12"]));

    expect(recorded).toHaveLength(1);
    expect(report.sessions).toEqual([
      recorded[0],
      `${recorded[0]}_standards`,
      `${recorded[0]}_spec`,
    ]);
    const brief = eve?.messages[0];
    expect(brief?.attempt).toBe("review-812-e1-a1");
    expect(brief?.message).toContain(repo.headSha);
    expect(brief?.message).toMatch(/R1: issue/);
    expect(brief?.message).not.toContain("Refunds are refused");
  });

  it("publishes the contradictions the agent found", async () => {
    repo = createFixtureRepository(RULE_ABIDING_HEAD);
    const contradiction = {
      findings: [windowMiss.title],
      detail: "The PR description says 60 days was agreed; R1 says 30.",
      resolution: "unresolved",
    };
    const { result } = await analyze(repo, () => ({
      calls: [...readCode, ...readRequirements("PR", "R1")],
      result: { ...specFail, contradictions: [contradiction] },
    }));
    expect(result.contradictions).toEqual([contradiction]);
  });

  it("asks the agent to correct a requirement quote its source does not contain", async () => {
    repo = createFixtureRepository(RULE_ABIDING_HEAD);
    const invented = {
      ...windowMiss,
      requirement: { source: "R1", quote: "Refunds are refused after 14 days." },
    };
    const { result } = await analyze(
      repo,
      firstThen(
        {
          calls: [...readCode, ...readRequirements("R1")],
          result: { ...specFail, findings: [invented] },
        },
        specFail,
      ),
    );

    expect(eve?.messages[1]?.message).toMatch(/14 days.*is not in R1/);
    expect(result.findings[0]?.requirement).toEqual(windowMiss.requirement);
  });

  it("requires every retrieved source to be assessed", async () => {
    repo = createFixtureRepository(RULE_ABIDING_HEAD);
    const { result } = await analyze(
      repo,
      firstThen(
        {
          calls: [...readCode, ...readRequirements("R1")],
          result: { ...specFail, specification: { scope: SCOPE, sources: [] } },
        },
        specFail,
      ),
    );

    expect(eve?.messages[1]?.message).toMatch(/R1 is not assessed/);
    expect(result.coverage.spec).toBe("performed");
  });

  it("refuses PASS while an applied source was read by an agent other than spec", async () => {
    repo = createFixtureRepository(RULE_ABIDING_HEAD);
    const { result } = await analyze(
      repo,
      firstThen(
        {
          calls: [...readCode, { name: "read_requirement_source", input: { id: "R1" } }],
          result: specPass,
        },
        {
          ...specPass,
          verdict: "INCOMPLETE",
          confidence: { score: 2, rationale: "Spec did not review R1." },
          assessments: {
            standards: specPass.assessments.standards,
            spec: { verdict: "INCOMPLETE", rationale: "R1 was not reviewed by spec." },
          },
          limitations: ["Spec did not review R1."],
        },
      ),
    );

    expect(eve?.messages[1]?.message).toMatch(/read in full by spec; not read: R1/);
    expect(result.verdict).toBe("INCOMPLETE");
    expect(result.specification?.sources[0]?.read).toBe("none");
    expect(result.limitations).toContain(`R1 (${ISSUE_7.url}) was not read by the spec subagent.`);
  });

  it("discloses a PR description it cannot read, so the author's stated scope was not considered", async () => {
    repo = createFixtureRepository(RULE_ABIDING_HEAD);
    const github = githubDouble({
      async pullRequest() {
        throw new SourceUnavailable("the installation does not grant Pull requests read");
      },
    });
    const { result } = await analyze(
      repo,
      () => ({ calls: [...readCode, ...readRequirements("R1")], result: specFail }),
      { github },
    );

    expect(result.specification?.description).toEqual({
      status: "unavailable",
      detail: "the installation does not grant Pull requests read",
    });
    expect(result.limitations).toContain(
      "The PR description could not be read (the installation does not grant Pull requests read), so its stated scope was not considered.",
    );
  });

  it("names every requirement source it cannot read in its limitations, and asks no correction", async () => {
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
    const { result, input } = await analyze(
      repo,
      () => ({ calls: readCode, result: generalPass }),
      {
        request,
        pages: { "https://docs.example.org/gone.md": new SourceUnavailable("answered HTTP 404") },
      },
    );
    const report = accepted(result, input);

    expect(eve?.messages).toHaveLength(1);
    expect(report.verdict).toBe("PASS");
    const limits = report.limitations.join("\n");
    expect(limits).toContain("R1 (https://github.com/acme/other/issues/3) could not be read:");
    expect(limits).toContain("R2 (https://www.notion.so/acme/Refund-spec-0123) could not be read:");
    expect(limits).toContain(
      "R3 (https://docs.example.org/gone.md) could not be read: answered HTTP 404.",
    );
  });

  it("does not treat a linked page that states no requirements as a specification", async () => {
    repo = createFixtureRepository(RULE_ABIDING_HEAD);
    const blog = "https://blog.example.org/why-we-refund";
    const { result, input } = await analyze(
      repo,
      () => ({
        calls: [...readCode, ...readRequirements("PR", "R1")],
        result: {
          ...generalPass,
          specification: {
            scope: "No requirements apply.",
            sources: [{ id: "R1", assessment: "not-requirements", detail: "A marketing post." }],
          },
        },
      }),
      {
        request: requestWith(repo, [{ kind: "link", url: blog }]),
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

    expect(report.coverage.spec).toBe("unavailable");
    expect(report.specification?.scope).toBeUndefined();
    expect(report.specification?.sources[0]).toMatchObject({
      status: "retrieved",
      assessment: { use: "not-requirements" },
      version: {
        sha256: createHash("sha256").update("We love our customers.").digest("hex"),
        title: "Why we refund",
      },
    });
    expect(report.limitations.join("\n")).toMatch(/R1.*not-requirements/);
  });

  it("discloses sources judged conflicting or ambiguous without reviewing against them", async () => {
    repo = createFixtureRepository(RULE_ABIDING_HEAD);
    const policy = "https://docs.example.org/refund-policy.md";
    const notes = "https://docs.example.org/refund-notes.md";
    const { result, input } = await analyze(
      repo,
      () => ({
        calls: [...readCode, ...readRequirements("PR", "R1", "R2", "R3")],
        result: {
          ...generalPass,
          specification: {
            scope: "The refund window; R1 and R2 disagree on it, R3 does not decide it.",
            sources: [
              { id: "R1", assessment: "conflicting", detail: "Says 30 days; R2 says 45 days." },
              { id: "R2", assessment: "conflicting", detail: "Says 45 days; R1 says 30 days." },
              { id: "R3", assessment: "ambiguous", detail: "Says refunds should be 'timely'." },
            ],
          },
        },
      }),
      {
        request: requestWith(repo, [
          ISSUE_7,
          { kind: "link", url: policy },
          { kind: "link", url: notes },
        ]),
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

    expect(report.verdict).toBe("PASS");
    expect(report.coverage).toEqual({ standards: "performed", spec: "unavailable" });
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
    expect(limits).toMatch(/R3 .*\(ambiguous\)/);
  });

  it("asks the agent to drop a finding that cites a source it judged ambiguous", async () => {
    repo = createFixtureRepository(RULE_ABIDING_HEAD);
    const ambiguous = {
      ...generalPass,
      specification: {
        scope: "The refund window, which R1 states but its comments put in doubt.",
        sources: [{ id: "R1", assessment: "ambiguous", detail: "Comments dispute the window." }],
      },
    };
    const { result } = await analyze(
      repo,
      firstThen(
        {
          calls: [...readCode, ...readRequirements("PR", "R1")],
          result: { ...ambiguous, verdict: "FAIL", findings: [windowMiss] },
        },
        ambiguous,
      ),
    );

    expect(eve?.messages[1]?.message).toMatch(/cites R1, assessed as ambiguous/);
    expect(result.findings).toEqual([]);
    expect(result.coverage.spec).toBe("unavailable");
  });

  it("refuses PASS on an applied requirement source truncated at retrieval", async () => {
    repo = createFixtureRepository(RULE_ABIDING_HEAD);
    const spec = "https://docs.example.org/spec.md";
    const incomplete = {
      ...specPass,
      verdict: "INCOMPLETE",
      confidence: { score: 2, rationale: "Only the start of R1 was available." },
      assessments: {
        standards: specPass.assessments.standards,
        spec: { verdict: "INCOMPLETE", rationale: "Only the start of R1 was available." },
      },
      limitations: ["Only the start of R1 was available."],
    };
    const { result, input } = await analyze(
      repo,
      firstThen({ calls: [...readCode, ...readRequirements("R1")], result: specPass }, incomplete),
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

    expect(eve?.messages[1]?.message).toMatch(/truncated at retrieval \(R1\)/);
    expect(report.verdict).toBe("INCOMPLETE");
    expect(report.limitations.join("\n")).toMatch(/R1.*truncated/);
  });
});
