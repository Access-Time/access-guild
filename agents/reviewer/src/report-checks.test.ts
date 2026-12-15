import type { ReadEntry } from "@access-guild/agent-runtime/read-log";
import { pullRequestTaskRequest } from "@access-guild/agent-worker/testing/pull-request-task-request";
import type { ChangedFile, RepositorySnapshot } from "@access-guild/repository";
import type { ProjectRule } from "@access-guild/repository/project-rules";
import {
  createFixtureRepository,
  fixtureGit,
} from "@access-guild/repository/testing/fixture-repository";
import { beforeAll, describe, expect, it } from "vitest";
import {
  type AgentReport,
  inspectionOf,
  quotedIn,
  type ReviewFacts,
  reportIssues,
  reportResult,
  trivialAllowed,
} from "./report-checks.ts";

type Finding = AgentReport["findings"][number];

const file = (path: string, lines: number, more: Partial<ChangedFile> = {}): ChangedFile => ({
  path,
  status: "modified",
  additions: lines,
  deletions: 0,
  binary: false,
  bytes: lines * 40,
  readability: "material",
  ...more,
});

const facts = (changed: ChangedFile[], more: Partial<ReviewFacts> = {}): ReviewFacts => ({
  snapshot: {} as RepositorySnapshot,
  changed,
  rules: [],
  requirements: { description: { title: "Refunds", body: "" } },
  ...more,
});

const read = (
  agent: string,
  path: string,
  scope: ReadEntry["scope"],
  from: number,
  to: number,
  total: number,
): ReadEntry => ({ agent, sessionId: null, path, scope, from, to, total });

const wholeDiff = (path: string, agent = "standards") => read(agent, path, "diff", 0, 40, 40);

const report = (more: Partial<AgentReport> = {}): AgentReport => ({
  depth: "full",
  verdict: "INCOMPLETE",
  confidence: {
    score: more.verdict === "PASS" ? 4 : 2,
    rationale: "Part of the change was reviewed.",
  },
  explanation: "Adds a refund path.",
  findings: [],
  ruleChanges: [],
  limitations: [],
  ...more,
});

const TITLE = "Zero refund accepted";
const WHERE = `finding "${TITLE}"`;

const finding = (more: Partial<Finding> = {}): Finding => ({
  axis: "standards",
  severity: "note",
  title: TITLE,
  detail: "A zero amount reaches the payment provider.",
  ...more,
});

const blockingStandards = finding({
  severity: "blocking",
  source: "CODING_STANDARDS.md (target branch): Refunds must reject zero amounts.",
});

const WINDOW_QUOTE = "Refunds are refused more than 30 days after capture.";

const requirements: ReviewFacts["requirements"] = {
  description: { title: "Refund window", body: "Adds the window." },
  spec: `# Refund window\n\n1. ${WINDOW_QUOTE}`,
};

const scoped = { scope: "The refund window." };

const specFinding = (more: Partial<Finding> = {}): Finding =>
  finding({ axis: "spec", requirement: { source: "SPEC", quote: WINDOW_QUOTE }, ...more });

const DELETED = "docs/adr/0002-event-sourcing.md";
let snapshot: RepositorySnapshot;

beforeAll(() => {
  const repo = createFixtureRepository();
  fixtureGit(repo.dir, "checkout", "-q", "feature");
  fixtureGit(repo.dir, "rm", "-q", DELETED);
  fixtureGit(repo.dir, "commit", "-q", "-m", "delete an ADR");
  const headSha = fixtureGit(repo.dir, "rev-parse", "HEAD");
  fixtureGit(repo.dir, "checkout", "-q", "main");
  snapshot = {
    attemptId: "review-812-e1-a1",
    repository: { id: 1001, fullName: "acme/web" },
    pullRequest: { number: 12 },
    gitDir: repo.gitDir,
    baseRef: "main",
    baseSha: repo.baseSha,
    headSha,
    mergeBase: repo.baseSha,
    ci: null,
  };
});

describe("report checks", () => {
  it("accepts a PASS whose files were read in full and whose finding points at existing lines", async () => {
    const issues = await reportIssues(
      report({
        verdict: "PASS",
        findings: [finding({ location: { path: "src/payments.ts", line: 2, endLine: 5 } })],
      }),
      [wholeDiff("src/payments.ts")],
      facts([file("src/payments.ts", 3)], { snapshot }),
    );
    expect(issues).toEqual([]);
  });

  it("refuses a FAIL verdict without a blocking finding", async () => {
    const issues = await reportIssues(
      report({ verdict: "FAIL", findings: [finding()] }),
      [],
      facts([]),
    );
    expect(issues).toEqual(["a FAIL verdict needs a blocking finding"]);
  });

  it("refuses a PASS verdict that keeps a blocking finding", async () => {
    const issues = await reportIssues(
      report({ verdict: "PASS", findings: [blockingStandards] }),
      [],
      facts([]),
    );
    expect(issues).toEqual(["a PASS verdict cannot keep blocking findings"]);
  });

  it.each([
    ["PASS", 2, "merge confidence 2 means do not merge: a PASS needs 3 to 5"],
    ["FAIL", 3, "merge confidence 3 means the PR can be merged: a FAIL needs 1 or 2"],
    ["INCOMPLETE", 5, "merge confidence 5 means the PR can be merged: a INCOMPLETE needs 1 or 2"],
  ] as const)(
    "refuses a %s verdict with a merge confidence of %i",
    async (verdict, score, issue) => {
      const findings = verdict === "FAIL" ? [blockingStandards] : [];
      const issues = await reportIssues(
        report({ verdict, findings, confidence: { score, rationale: "Read in full." } }),
        [],
        facts([]),
      );
      expect(issues).toContain(issue);
    },
  );

  it("requires a blocking standards finding to name the rule or correctness property it breaks", async () => {
    const { source: _, ...unsourced } = blockingStandards;
    const issues = await reportIssues(
      report({ verdict: "FAIL", findings: [unsourced, finding({ title: "A note" })] }),
      [],
      facts([]),
    );
    expect(issues).toEqual([
      `${WHERE} is blocking: name in source the rule it breaks or the correctness property`,
    ]);
  });

  describe("finding locations", () => {
    const located = async (location: Finding["location"], reads: ReadEntry[]) =>
      reportIssues(
        report({ findings: [finding({ location })] }),
        reads,
        facts([file("src/payments.ts", 3), file(DELETED, 0, { status: "deleted" })], {
          snapshot,
        }),
      );

    it("refuses a location in a file no agent read", async () => {
      expect(await located({ path: "src/api/handler.ts", line: 1 }, [])).toEqual([
        `${WHERE} points at src/api/handler.ts, which no agent read through the review tools`,
      ]);
    });

    it("refuses a location at a path that exists at neither commit", async () => {
      expect(
        await located({ path: "src/missing.ts", line: 1 }, [wholeDiff("src/missing.ts")]),
      ).toEqual([`${WHERE}: src/missing.ts does not exist at the head commit`]);
    });

    it("refuses a line past the end of the file at the head commit", async () => {
      expect(
        await located({ path: "src/payments.ts", line: 6 }, [wholeDiff("src/payments.ts")]),
      ).toEqual([`${WHERE}: line 6 is past the 5 lines of src/payments.ts`]);
    });

    it("refuses an end line past the end of the file", async () => {
      expect(
        await located({ path: "src/payments.ts", line: 2, endLine: 9 }, [
          wholeDiff("src/payments.ts"),
        ]),
      ).toEqual([`${WHERE}: line 9 is past the 5 lines of src/payments.ts`]);
    });

    it("refuses an end line before the start line", async () => {
      expect(
        await located({ path: "src/payments.ts", line: 4, endLine: 2 }, [
          wholeDiff("src/payments.ts"),
        ]),
      ).toEqual([`${WHERE}: endLine 2 is before line 4`]);
    });

    it("checks a location in a deleted file against the base commit", async () => {
      const reads = [wholeDiff(DELETED)];
      expect(await located({ path: DELETED, line: 5 }, reads)).toEqual([]);
      expect(await located({ path: DELETED, line: 6 }, reads)).toEqual([
        `${WHERE}: line 6 is past the 5 lines of ${DELETED}`,
      ]);
    });
  });

  describe("spec findings", () => {
    const specIssues = (findings: Finding[], verdict: AgentReport["verdict"] = "INCOMPLETE") =>
      reportIssues(
        report({ verdict, findings, specification: scoped }),
        [],
        facts([], { requirements }),
      );

    it("requires a spec finding to cite a quote from SPEC", async () => {
      const { requirement: _, ...uncited } = specFinding();
      expect(await specIssues([uncited])).toEqual([
        `${WHERE} is a spec finding: cite a quote from SPEC`,
      ]);
    });

    it("refuses a quote that SPEC does not contain", async () => {
      expect(
        await specIssues([
          specFinding({
            requirement: { source: "SPEC", quote: "Refunds are refused after 14 days." },
          }),
        ]),
      ).toEqual([
        `${WHERE}: "Refunds are refused after 14 days." is not in SPEC; quote the requirement exactly (at most 3 parts joined by "...", each at least 12 characters)`,
      ]);
    });

    it("requires a blocking spec finding to point at the code that misses the requirement", async () => {
      expect(await specIssues([specFinding({ severity: "blocking" })], "FAIL")).toEqual([
        `${WHERE} is blocking: point its location at the code that misses the requirement`,
      ]);
    });

    it("accepts a cited, quoted spec note", async () => {
      expect(await specIssues([specFinding()])).toEqual([]);
    });

    it("refuses a spec finding when the PR has no spec", async () => {
      expect(await reportIssues(report({ findings: [specFinding()] }), [], facts([]))).toEqual([
        `${WHERE} is a spec finding, but this PR has no spec: remove it`,
      ]);
    });
  });

  describe("the spec", () => {
    it("requires a full review of a PR with a spec to state its scope", async () => {
      expect(await reportIssues(report(), [], facts([], { requirements }))).toEqual([
        "state in specification.scope which part of SPEC the change covers",
      ]);
    });

    it("refuses a specification when the PR has no spec", async () => {
      expect(await reportIssues(report({ specification: scoped }), [], facts([]))).toEqual([
        "this PR has no spec: remove specification",
      ]);
    });

    it("refuses a PASS while spec did not read SPEC in full", async () => {
      const pass = report({ verdict: "PASS", specification: scoped });
      expect(await reportIssues(pass, [], facts([], { requirements }))).toEqual([
        "PASS needs SPEC read in full by spec. Have spec read it, or report INCOMPLETE",
      ]);
      expect(
        await reportIssues(
          pass,
          [read("spec", "SPEC", "requirement", 0, 60, 60)],
          facts([], { requirements }),
        ),
      ).toEqual([]);
    });
  });

  describe("axis results", () => {
    const fail = { verdict: "FAIL" as const, rationale: "A rule is broken." };
    const pass = { verdict: "PASS" as const, rationale: "Nothing is broken." };

    it("accepts axis results that agree with the findings and the verdict", async () => {
      const issues = await reportIssues(
        report({
          verdict: "FAIL",
          findings: [blockingStandards],
          assessments: { standards: fail },
        }),
        [],
        facts([]),
      );
      expect(issues).toEqual([]);
    });

    it("refuses axis results that disagree with the findings, the verdict or the spec review", async () => {
      const issues = await reportIssues(
        report({
          verdict: "FAIL",
          findings: [blockingStandards],
          assessments: { standards: pass, spec: fail },
        }),
        [],
        facts([]),
      );
      expect(issues).toEqual([
        "a standards result with a blocking standards finding must be FAIL",
        "this PR has no spec: remove assessments.spec",
        "a spec FAIL result needs a blocking spec finding",
      ]);
    });

    it("refuses a PASS verdict while an axis result does not pass", async () => {
      const issues = await reportIssues(
        report({
          verdict: "PASS",
          assessments: { standards: { verdict: "INCOMPLETE", rationale: "Not all read." } },
        }),
        [],
        facts([]),
      );
      expect(issues).toEqual(["a PASS verdict needs every axis to PASS (standards is INCOMPLETE)"]);
    });
  });

  describe("follow-ups on a previous review", () => {
    const withPrevious = facts([], { earlierIds: ["E1", "E2", "E3"] });
    const carried = finding({ earlier: "E1" });
    const resolved = [{ earlier: "E2", reason: "Zero amounts are now rejected." }];
    const withdrawn = [{ earlier: "E3", reason: "The helper is used only in tests." }];

    it("accepts exactly one follow-up for each earlier finding", async () => {
      const issues = await reportIssues(
        report({ findings: [carried, finding({ title: "New note" })], resolved, withdrawn }),
        [],
        withPrevious,
      );
      expect(issues).toEqual([]);
    });

    it("asks for a follow-up for an earlier finding it left out", async () => {
      const issues = await reportIssues(
        report({ findings: [carried], resolved }),
        [],
        withPrevious,
      );
      expect(issues).toEqual([
        "earlier finding E3 has no follow-up: carry it as a finding with earlier E3, or list it in resolved or withdrawn",
      ]);
    });

    it("asks to keep one follow-up for an earlier finding followed up twice", async () => {
      const issues = await reportIssues(
        report({
          findings: [carried],
          resolved: [...resolved, { earlier: "E1", reason: "Fixed." }],
          withdrawn,
        }),
        [],
        withPrevious,
      );
      expect(issues).toEqual([
        "earlier finding E1 has 2 follow-ups (finding, resolved): keep exactly one",
      ]);
    });

    it("asks to drop a follow-up for an earlier finding that does not exist", async () => {
      const issues = await reportIssues(
        report({
          findings: [carried, finding({ title: "New note", earlier: "E4" })],
          resolved,
          withdrawn,
        }),
        [],
        withPrevious,
      );
      expect(issues).toEqual(["E4 is not an earlier finding: the previous review has E1, E2, E3"]);
    });

    it("asks to drop every follow-up when there is no previous review", async () => {
      const issues = await reportIssues(
        report({ findings: [carried], resolved, withdrawn }),
        [],
        facts([]),
      );
      expect(issues).toEqual([
        "there is no previous review: remove earlier from the findings and remove resolved and withdrawn",
      ]);
    });

    it("asks to drop an empty resolved or withdrawn list when there is no previous review", async () => {
      const issues = await reportIssues(report({ resolved: [], withdrawn: [] }), [], facts([]));
      expect(issues).toEqual([
        "there is no previous review: remove earlier from the findings and remove resolved and withdrawn",
      ]);
    });

    it("carries the follow-ups into the review report", () => {
      const fields = reportResult(report({ findings: [carried], resolved, withdrawn }), {
        facts: facts([], { snapshot, earlierIds: ["E1", "E2", "E3"] }),
        reads: [],
        sessions: ["ses_1"],
        input: {
          request: pullRequestTaskRequest(),
          taskId: "812",
          epoch: 1,
          attemptId: "review-812-e1-a1",
          signal: AbortSignal.timeout(30_000),
          recordSession: () => {},
        },
      });
      expect(fields.findings).toEqual([carried]);
      expect(fields.resolved).toEqual(resolved);
      expect(fields.withdrawn).toEqual(withdrawn);
    });

    it("refuses a PASS that keeps a carried blocking finding", async () => {
      const issues = await reportIssues(
        report({
          verdict: "PASS",
          findings: [{ ...blockingStandards, earlier: "E1" }],
          resolved,
          withdrawn,
        }),
        [],
        withPrevious,
      );
      expect(issues).toContain("a PASS verdict cannot keep blocking findings");
    });
  });

  describe("trivial depth", () => {
    const notes = facts([file("docs/notes.md", 2)]);

    it("is refused for a change that does not allow it", async () => {
      const issues = await reportIssues(
        report({ depth: "trivial" }),
        [],
        facts([file("src/payments.ts", 1)]),
      );
      expect(issues).toEqual([
        "depth trivial is only for a small documentation-only change with no rule change and no spec: run a full review",
      ]);
    });

    it("counts the reviewer agent's own reads toward a PASS", async () => {
      const issues = await reportIssues(
        report({ depth: "trivial", verdict: "PASS" }),
        [wholeDiff("docs/notes.md", "reviewer")],
        notes,
      );
      expect(issues).toEqual([]);
    });

    it("does not count the standards subagent's reads, and tells the reviewer agent to read", async () => {
      const issues = await reportIssues(
        report({ depth: "trivial", verdict: "PASS" }),
        [wholeDiff("docs/notes.md", "standards")],
        notes,
      );
      expect(issues).toEqual([
        "PASS needs every required file read in full by you; not read: docs/notes.md. Read them, or report INCOMPLETE and say why",
      ]);
    });

    it("names the standards subagent as the reader a full review needs", async () => {
      const issues = await reportIssues(
        report({ verdict: "PASS" }),
        [wholeDiff("src/payments.ts", "reviewer")],
        facts([file("src/payments.ts", 1)]),
      );
      expect(issues).toEqual([
        "PASS needs every required file read in full by standards; not read: src/payments.ts. Read them, or report INCOMPLETE and say why",
      ]);
    });
  });
});

describe("inspection coverage", () => {
  it("records a file read only in part as truncated", () => {
    const inspection = inspectionOf(
      [read("standards", "src/payments.ts", "head", 1, 2, 5)],
      facts([file("src/payments.ts", 3)]),
      "full",
    );
    expect(inspection.gaps).toEqual([{ path: "src/payments.ts", reason: "truncated" }]);
  });

  it("covers a deleted file by its base view, not its head view", () => {
    const deleted = facts([file(DELETED, 0, { status: "deleted" })]);
    expect(
      inspectionOf([read("standards", DELETED, "base", 1, 5, 5)], deleted, "full").gaps,
    ).toEqual([]);
    expect(
      inspectionOf([read("standards", DELETED, "head", 1, 5, 5)], deleted, "full").gaps,
    ).toEqual([{ path: DELETED, reason: "not-inspected" }]);
  });
});

describe("trivial depth eligibility", () => {
  it("allows a small documentation-only change", () => {
    expect(
      trivialAllowed(
        facts([
          file("docs/notes.md", 3),
          file("pnpm-lock.yaml", 400, { readability: "not-material" }),
        ]),
      ),
    ).toBe(true);
  });

  it("allows exactly 20 changed lines", () => {
    expect(trivialAllowed(facts([file("docs/notes.md", 15, { deletions: 5 })]))).toBe(true);
  });

  it("refuses code, a large change, a changed rule, an unreadable document or a spec", () => {
    expect(trivialAllowed(facts([file("src/payments.ts", 1)]))).toBe(false);
    expect(trivialAllowed(facts([file("docs/notes.md", 21)]))).toBe(false);
    expect(trivialAllowed(facts([file("docs/notes.md", 1, { additions: null })]))).toBe(false);
    expect(trivialAllowed(facts([file("docs/notes.md", 1, { readability: "unreadable" })]))).toBe(
      false,
    );
    const rule: ProjectRule = {
      path: "AGENTS.md",
      kind: "agent-guide",
      at: "both",
      required: true,
      changedByPr: "modified",
    };
    expect(trivialAllowed(facts([file("AGENTS.md", 1)], { rules: [rule] }))).toBe(false);
    expect(trivialAllowed(facts([file("docs/notes.md", 1)], { requirements }))).toBe(false);
  });
});

describe("requirement quotes", () => {
  const source = "## Requirements\n\n1. Refunds are refused more than **30 days** after capture.";

  it("finds a quote across markdown emphasis and in parts joined by an ellipsis", () => {
    expect(quotedIn("Refunds are refused more than 30 days after capture.", source)).toBe(true);
    expect(quotedIn("Refunds are refused ... 30 days after capture", source)).toBe(true);
  });

  it("refuses invented words and parts too short to be a requirement", () => {
    expect(quotedIn("Refunds are refused after 14 days.", source)).toBe(false);
    expect(quotedIn("Refunds ... 30 days", source)).toBe(false);
  });

  it("refuses parts quoted out of their order in the source", () => {
    expect(quotedIn("30 days after capture ... Refunds are refused", source)).toBe(false);
  });

  it("refuses more than three parts", () => {
    const long =
      "Refunds are refused more than thirty days after the capture of the original charge.";
    expect(
      quotedIn("Refunds are refused ... more than thirty days ... the original charge", long),
    ).toBe(true);
    expect(
      quotedIn(
        "Refunds are refused ... more than thirty days ... after the capture ... the original charge",
        long,
      ),
    ).toBe(false);
  });
});
