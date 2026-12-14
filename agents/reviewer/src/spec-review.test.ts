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
import type { TaskTrigger } from "@access-guild/contracts/task-request";
import type { PullRequestTaskRequest } from "@access-guild/repository/pull-request-task";
import type { RepositorySource } from "@access-guild/repository/repository-workspace";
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

const SPEC =
  "## Requirements\n\n1. Refunds are refused more than **30 days** after capture.\n2. Partial refunds are supported.";

const DESCRIPTION = {
  title: "Refund window",
  body: `Adds the refund window.\n\n## Spec\n\n${SPEC}`,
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
  overrides: { spec?: string; trigger?: TaskTrigger } = { spec: SPEC },
): PullRequestTaskRequest {
  return pullRequestTaskRequest({
    head: fixture.headSha,
    baseSha: fixture.baseSha,
    number: 12,
    description: DESCRIPTION,
    ...overrides,
  });
}

const sourceOf = (fixture: FixtureRepository): RepositorySource => ({
  async remote() {
    return { url: fixture.gitDir, allowFile: true };
  },
  async ci() {
    return { ci: null, unavailable: "No CI in the fixture." };
  },
});

const MANUAL: TaskTrigger = { kind: "manual", commentId: 41, sender: "octo-maintainer" };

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
  requirement: { source: "SPEC", quote: WINDOW_QUOTE },
};

const SCOPE = "The spec's refund window requirement is in scope. Partial refunds are not touched.";

const specFail = {
  depth: "full",
  verdict: "FAIL",
  confidence: { score: 2, rationale: "The window constant contradicts SPEC directly." },
  explanation: "Adds a 60-day refund window to refund(); the spec asks for 30 days.",
  findings: [windowMiss],
  ruleChanges: [],
  specification: { scope: SCOPE },
  assessments: {
    standards: { verdict: "PASS", rationale: "Validation and integer cents are kept." },
    spec: { verdict: "FAIL", rationale: "The window constant contradicts SPEC directly." },
  },
  limitations: [],
};

const specPass = {
  ...specFail,
  verdict: "PASS",
  confidence: { score: 4, rationale: "The window matches SPEC." },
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
    workspace: reviewWorkspace.at({ root, sourceFor: () => sourceOf(fixture) }),
  });
  const recorded: string[] = [];
  const input: AttemptInput<PullRequestTaskRequest> = {
    request: options.request ?? requestWith(fixture),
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

describe("review against the spec", () => {
  it("keeps a standards PASS and a spec FAIL distinct in one report, recording the spec it read", async () => {
    repo = createFixtureRepository(RULE_ABIDING_HEAD);
    const { result, input, recorded } = await analyze(repo, () => ({
      calls: [...readCode, ...readRequirements("PR", "SPEC")],
      result: specFail,
    }));
    const report = accepted(result, input);

    expect(report.verdict).toBe("FAIL");
    expect(report.coverage).toEqual({ standards: "performed", spec: "performed" });
    expect(report.assessments).toEqual(specFail.assessments);
    expect(report.findings).toEqual([{ ...windowMiss, source: `SPEC: "${WINDOW_QUOTE}"` }]);
    expect(report.specification).toEqual({
      scope: SCOPE,
      spec: {
        status: "present",
        sha256: createHash("sha256").update(SPEC).digest("hex"),
        bytes: Buffer.byteLength(SPEC),
        read: "complete",
      },
    });
    expect(recorded).toHaveLength(1);
    expect(report.sessions).toEqual([
      recorded[0],
      `${recorded[0]}_standards`,
      `${recorded[0]}_spec`,
    ]);
    const brief = eve?.messages[0];
    expect(brief?.attempt).toBe("review-812-e1-a1");
    expect(brief?.message).toContain(repo.headSha);
    expect(brief?.message).toMatch(/The spec is "SPEC"/);
    expect(brief?.message).toMatch(/"PR".*not a requirement/);
    expect(brief?.message).not.toContain("Refunds are refused");
  });

  it("publishes the contradictions the agent found", async () => {
    repo = createFixtureRepository(RULE_ABIDING_HEAD);
    const contradiction = {
      findings: [windowMiss.title],
      detail: "The PR description says 60 days was agreed; SPEC says 30.",
      resolution: "unresolved",
    };
    const { result } = await analyze(repo, () => ({
      calls: [...readCode, ...readRequirements("PR", "SPEC")],
      result: { ...specFail, contradictions: [contradiction] },
    }));
    expect(result.contradictions).toEqual([contradiction]);
  });

  it("asks the agent to correct a quote the spec does not contain", async () => {
    repo = createFixtureRepository(RULE_ABIDING_HEAD);
    const invented = {
      ...windowMiss,
      requirement: { source: "SPEC", quote: "Refunds are refused after 14 days." },
    };
    const { result } = await analyze(
      repo,
      firstThen(
        {
          calls: [...readCode, ...readRequirements("SPEC")],
          result: { ...specFail, findings: [invented] },
        },
        specFail,
      ),
    );

    expect(eve?.messages[1]?.message).toMatch(/14 days.*is not in SPEC/);
    expect(result.findings[0]?.requirement).toEqual(windowMiss.requirement);
  });

  it("asks the agent to state the scope of a spec review", async () => {
    repo = createFixtureRepository(RULE_ABIDING_HEAD);
    const { specification: _, ...unscoped } = specFail;
    const { result } = await analyze(
      repo,
      firstThen({ calls: [...readCode, ...readRequirements("SPEC")], result: unscoped }, specFail),
    );

    expect(eve?.messages[1]?.message).toMatch(/specification\.scope/);
    expect(result.coverage.spec).toBe("performed");
  });

  it("refuses PASS while the spec was read by an agent other than spec", async () => {
    repo = createFixtureRepository(RULE_ABIDING_HEAD);
    const { result } = await analyze(
      repo,
      firstThen(
        {
          calls: [...readCode, { name: "read_requirement_source", input: { id: "SPEC" } }],
          result: specPass,
        },
        {
          ...specPass,
          verdict: "INCOMPLETE",
          confidence: { score: 2, rationale: "Spec did not review SPEC." },
          assessments: {
            standards: specPass.assessments.standards,
            spec: { verdict: "INCOMPLETE", rationale: "SPEC was not reviewed by spec." },
          },
          limitations: ["Spec did not review SPEC."],
        },
      ),
    );

    expect(eve?.messages[1]?.message).toMatch(/SPEC read in full by spec/);
    expect(result.verdict).toBe("INCOMPLETE");
    expect(result.specification?.spec).toMatchObject({ status: "present", read: "none" });
    expect(result.limitations).toContain("SPEC was not read by the spec subagent.");
  });
});

describe("review without a spec", () => {
  it("states that a person with write access confirmed a manual review without a spec", async () => {
    repo = createFixtureRepository(RULE_ABIDING_HEAD);
    const { result, input } = await analyze(
      repo,
      () => ({ calls: [...readCode, ...readRequirements("PR")], result: generalPass }),
      { request: requestWith(repo, { trigger: MANUAL }) },
    );
    const report = accepted(result, input);

    expect(report.verdict).toBe("PASS");
    expect(report.coverage).toEqual({ standards: "performed", spec: "unavailable" });
    expect(report.specification).toEqual({
      spec: { status: "absent", confirmedBy: "octo-maintainer" },
    });
    expect(report.limitations).toContain(
      "No spec: a manual review that octo-maintainer, a person with write access, confirmed without a spec. This is a general review against the repository's own rules and engineering correctness, not a spec review.",
    );
    expect(eve?.messages[0]?.message).toMatch(/No spec is present/);
    expect(eve?.messages[0]?.message).toMatch(/octo-maintainer.*confirmed a review without a spec/);
  });

  it("asks the agent to drop a spec finding when there is no spec", async () => {
    repo = createFixtureRepository(RULE_ABIDING_HEAD);
    const { result } = await analyze(
      repo,
      firstThen(
        {
          calls: [...readCode, ...readRequirements("PR")],
          result: { ...generalPass, verdict: "FAIL", findings: [windowMiss] },
        },
        generalPass,
      ),
      { request: requestWith(repo, { trigger: MANUAL }) },
    );

    expect(eve?.messages[1]?.message).toMatch(/this PR has no spec/);
    expect(result.findings).toEqual([]);
  });

  it("records no spec entry for an automatic review without a spec", async () => {
    repo = createFixtureRepository(RULE_ABIDING_HEAD);
    const { result, input } = await analyze(
      repo,
      () => ({ calls: readCode, result: generalPass }),
      { request: requestWith(repo, {}) },
    );
    const report = accepted(result, input);

    expect(report.specification).toBeUndefined();
    expect(report.limitations.join("\n")).toMatch(/^No spec: the PR description has no ## Spec/m);
  });
});
