import { type ReadEntry, readCoverage } from "@access-guild/agent-runtime/read-log";
import type { PreviousReview } from "@access-guild/agent-worker/board-client";
import {
  closedFollowUp,
  earlierFindingId,
  type RequirementSource,
  type ReviewInspection,
  type ReviewReport,
} from "@access-guild/contracts/review-report";
import { lineCount } from "@access-guild/repository";
import type { ProjectRule } from "@access-guild/repository/project-rules";
import type { PullRequestFacts } from "@access-guild/repository/pull-request-workspace";
import type { RetrievedRequirements } from "@access-guild/repository/requirement-sources";
import { z } from "zod";

const text = (max = 4000) => z.string().trim().min(1).max(max);

const findingLocation = z
  .object({
    path: text(500),
    line: z.number().int().positive().optional(),
    endLine: z.number().int().positive().optional(),
  })
  .strict();

const axisResult = z
  .object({ verdict: z.enum(["PASS", "FAIL", "INCOMPLETE"]), rationale: text() })
  .strict();

export const agentReport = z
  .object({
    depth: z.enum(["trivial", "full"]),
    verdict: z.enum(["PASS", "FAIL", "INCOMPLETE"]),
    confidence: z.object({ score: z.number().int().min(1).max(5), rationale: text() }).strict(),
    explanation: text(),
    summary: text(600).optional(),
    findings: z
      .array(
        z
          .object({
            axis: z.enum(["standards", "spec"]),
            severity: z.enum(["blocking", "note"]),
            title: text(200),
            detail: text(),
            location: findingLocation.optional(),
            source: text(500).optional(),
            requirement: z
              .object({ source: text(10), quote: text(500) })
              .strict()
              .optional(),
            earlier: earlierFindingId.optional(),
          })
          .strict(),
      )
      .max(100),
    resolved: z.array(closedFollowUp).max(200).optional(),
    withdrawn: z.array(closedFollowUp).max(200).optional(),
    ruleChanges: z
      .array(
        z
          .object({
            path: text(500),
            change: z.enum(["added", "modified", "deleted", "renamed"]),
            assessment: z.enum(["clarifies", "strengthens", "weakens", "unclear"]),
            detail: text(),
          })
          .strict(),
      )
      .max(100),
    specification: z
      .object({
        scope: text(),
        sources: z
          .array(
            z
              .object({
                id: text(10),
                assessment: z.enum([
                  "applied",
                  "context-only",
                  "not-requirements",
                  "ambiguous",
                  "conflicting",
                ]),
                detail: text(),
              })
              .strict(),
          )
          .max(10),
      })
      .strict()
      .optional(),
    assessments: z
      .object({ standards: axisResult.optional(), spec: axisResult.optional() })
      .strict()
      .optional(),
    contradictions: z
      .array(
        z
          .object({
            findings: z.array(text(200)).max(10),
            detail: text(),
            resolution: z.enum(["resolved", "unresolved"]),
          })
          .strict(),
      )
      .max(20)
      .optional(),
    limitations: z.array(text(1000)).max(30),
  })
  .strict();

export type AgentReport = z.infer<typeof agentReport>;

export type ReviewReportFields = Omit<ReviewReport, "schema" | "binding">;

export interface ReviewFacts extends PullRequestFacts {
  rules: ProjectRule[];
  previous?: PreviousReview;
  earlierIds?: string[];
}

const TRIVIAL_MAX_LINES = 20;
const DOCUMENT = /\.(md|mdx|markdown|txt|rst|adoc)$/i;

export function trivialAllowed({ changed, rules, requirements }: ReviewFacts): boolean {
  const material = changed.filter((file) => file.readability !== "not-material");
  const lines = material.reduce(
    (sum, file) => sum + (file.additions ?? Infinity) + (file.deletions ?? Infinity),
    0,
  );
  return (
    material.every((file) => file.readability === "material" && DOCUMENT.test(file.path)) &&
    lines <= TRIVIAL_MAX_LINES &&
    rules.every((rule) => rule.changedByPr === null) &&
    !requirements.sources.some((source) => source.status === "retrieved")
  );
}

export function requirementReads(reads: ReadEntry[], requirements: RetrievedRequirements) {
  const bySpec = reads.filter((read) => read.agent === "spec");
  return new Map(
    requirements.sources
      .filter((source) => source.status === "retrieved")
      .map((source) => [source.id, readCoverage(bySpec, source.id, "requirement")]),
  );
}

export function inspectionOf(
  reads: ReadEntry[],
  facts: ReviewFacts,
  depth: AgentReport["depth"],
): ReviewInspection {
  const reviewer = depth === "trivial" ? "reviewer" : "standards";
  const own = reads.filter((read) => read.agent === reviewer);
  const gaps: ReviewInspection["gaps"] = [];
  for (const file of facts.changed) {
    if (file.readability === "not-material") continue;
    if (file.readability === "unreadable") {
      gaps.push({
        path: file.path,
        reason: "unreadable",
        detail: file.reason ?? "cannot be read as text",
      });
      continue;
    }
    const views = [
      readCoverage(own, file.path, "diff"),
      readCoverage(own, file.path, file.status === "deleted" ? "base" : "head"),
    ];
    if (views.includes("complete")) continue;
    gaps.push({
      path: file.path,
      reason: views.includes("partial") ? "truncated" : "not-inspected",
    });
  }
  if (depth === "full") {
    for (const rule of facts.rules) {
      if (!rule.required) continue;
      const views = [
        readCoverage(own, rule.path, "base"),
        ...(rule.changedByPr ? [] : [readCoverage(own, rule.path, "head")]),
      ];
      if (views.includes("complete")) continue;
      gaps.push({
        path: rule.path,
        reason: views.includes("partial") ? "truncated" : "not-inspected",
      });
    }
  }
  const files = [
    ...new Set(reads.filter((read) => read.scope !== "requirement").map((read) => read.path)),
  ].sort();
  return { files, gaps };
}

const comparable = (value: string) =>
  value
    .toLowerCase()
    .replace(/[*_`>#|\\]/g, " ")
    .replace(/[“”]/g, '"')
    .replace(/[‘’]/g, "'")
    .replace(/\s+/g, " ")
    .trim();

const MIN_QUOTE_PART = 12;
const MAX_QUOTE_PARTS = 3;

export function quotedIn(quote: string, source: string): boolean {
  const haystack = comparable(source);
  const parts = quote
    .split(/\.\.\.|…/)
    .map(comparable)
    .filter((part) => part.length > 0);
  if (parts.length === 0 || parts.length > MAX_QUOTE_PARTS) return false;
  if (parts.some((part) => part.length < MIN_QUOTE_PART)) return false;
  let from = 0;
  for (const part of parts) {
    const at = haystack.indexOf(part, from);
    if (at < 0) return false;
    from = at + part.length;
  }
  return true;
}

export async function reportIssues(
  report: AgentReport,
  reads: ReadEntry[],
  facts: ReviewFacts,
): Promise<string[]> {
  const issues: string[] = [];
  const retrieved = facts.requirements.sources.filter((source) => source.status === "retrieved");
  const blocking = report.findings.some((finding) => finding.severity === "blocking");

  if (report.depth === "trivial" && !trivialAllowed(facts)) {
    issues.push(
      "depth trivial is only for a small documentation-only change with no rule change and no requirement source: run a full review",
    );
  }
  if (report.verdict === "FAIL" && !blocking)
    issues.push("a FAIL verdict needs a blocking finding");
  if (report.verdict === "PASS" && blocking)
    issues.push("a PASS verdict cannot keep blocking findings");
  const score = report.confidence.score;
  if (report.verdict === "PASS" && score < 3)
    issues.push(`merge confidence ${score} means do not merge: a PASS needs 3 to 5`);
  if (report.verdict !== "PASS" && score > 2)
    issues.push(
      `merge confidence ${score} means the PR can be merged: a ${report.verdict} needs 1 or 2`,
    );
  issues.push(...assessmentIssues(report, retrieved));
  issues.push(...followUpIssues(report, facts.earlierIds));

  const inspection = inspectionOf(reads, facts, report.depth);
  if (report.verdict === "PASS" && inspection.gaps.length > 0) {
    const reader = report.depth === "trivial" ? "you" : "standards";
    issues.push(
      `PASS needs every required file read in full by ${reader}; not read: ${inspection.gaps.map((gap) => gap.path).join(", ")}. Read them, or report INCOMPLETE and say why`,
    );
  }

  const read = new Set(inspection.files);
  for (const finding of report.findings) {
    const where = `finding "${finding.title.slice(0, 80)}"`;
    if (finding.location) {
      issues.push(...(await locationIssues(where, finding.location, read, facts)));
    }
    if (finding.axis === "standards" && finding.severity === "blocking" && !finding.source) {
      issues.push(
        `${where} is blocking: name in source the rule it breaks or the correctness property`,
      );
    }
    if (finding.axis === "spec") {
      issues.push(...specFindingIssues(where, finding, report, facts));
    }
  }

  const assessed = new Set(report.ruleChanges.map((change) => change.path));
  for (const rule of facts.rules) {
    if (rule.changedByPr !== null && !assessed.has(rule.path)) {
      issues.push(
        `the PR changes governing rule ${rule.path} (${rule.changedByPr}): assess it in ruleChanges`,
      );
    }
  }

  if (retrieved.length > 0) {
    const sources = report.specification?.sources ?? [];
    for (const source of retrieved) {
      if (!sources.some((entry) => entry.id === source.id)) {
        issues.push(`requirement source ${source.id} is not assessed in specification.sources`);
      }
    }
    for (const entry of sources) {
      if (!retrieved.some((source) => source.id === entry.id)) {
        issues.push(
          `specification.sources assesses ${entry.id}, which is not a retrieved requirement source`,
        );
      }
    }
    const reads_ = requirementReads(reads, facts.requirements);
    const unread = sources
      .filter((entry) => entry.assessment === "applied" && reads_.get(entry.id) !== "complete")
      .map((entry) => entry.id);
    if (report.verdict === "PASS" && unread.length > 0) {
      issues.push(
        `PASS needs every applied requirement source read in full by spec; not read: ${unread.join(", ")}. Have spec read them, or report INCOMPLETE`,
      );
    }
    const truncated = sources
      .filter(
        (entry) =>
          entry.assessment === "applied" &&
          retrieved.some((source) => source.id === entry.id && source.version?.truncated),
      )
      .map((entry) => entry.id);
    if (report.verdict === "PASS" && truncated.length > 0) {
      issues.push(
        `PASS cannot rest on a requirement source truncated at retrieval (${truncated.join(", ")}): report INCOMPLETE and say only its start was available`,
      );
    }
  }
  return issues;
}

function assessmentIssues(
  report: AgentReport,
  retrieved: RetrievedRequirements["sources"],
): string[] {
  const issues: string[] = [];
  const applied = (report.specification?.sources ?? []).some(
    (entry) => entry.assessment === "applied" && retrieved.some((source) => source.id === entry.id),
  );
  for (const axis of ["standards", "spec"] as const) {
    const result = report.assessments?.[axis];
    if (!result) continue;
    if (axis === "spec" && !applied) {
      issues.push(
        "assessments.spec needs a spec review against an applied requirement source: remove it",
      );
    }
    const blocking = report.findings.some(
      (finding) => finding.axis === axis && finding.severity === "blocking",
    );
    if (result.verdict === "FAIL" && !blocking) {
      issues.push(`a ${axis} FAIL result needs a blocking ${axis} finding`);
    }
    if (result.verdict !== "FAIL" && blocking) {
      issues.push(`a ${axis} result with a blocking ${axis} finding must be FAIL`);
    }
    if (report.verdict === "PASS" && result.verdict !== "PASS") {
      issues.push(`a PASS verdict needs every axis to PASS (${axis} is ${result.verdict})`);
    }
  }
  return issues;
}

const NO_PREVIOUS_REVIEW =
  "there is no previous review: remove earlier from the findings and remove resolved and withdrawn";

function followUpIssues(report: AgentReport, earlierIds: string[] | undefined): string[] {
  const followUps = [
    ...report.findings.flatMap((finding) =>
      finding.earlier ? [{ earlier: finding.earlier, where: "finding" }] : [],
    ),
    ...(report.resolved ?? []).map(({ earlier }) => ({ earlier, where: "resolved" })),
    ...(report.withdrawn ?? []).map(({ earlier }) => ({ earlier, where: "withdrawn" })),
  ];
  if (earlierIds === undefined) {
    const named = followUps.length > 0 || report.resolved || report.withdrawn;
    return named ? [NO_PREVIOUS_REVIEW] : [];
  }
  const issues: string[] = [];
  for (const id of earlierIds) {
    const places = followUps.filter((entry) => entry.earlier === id).map((entry) => entry.where);
    if (places.length === 0) {
      issues.push(
        `earlier finding ${id} has no follow-up: carry it as a finding with earlier ${id}, or list it in resolved or withdrawn`,
      );
    } else if (places.length > 1) {
      issues.push(
        `earlier finding ${id} has ${places.length} follow-ups (${places.join(", ")}): keep exactly one`,
      );
    }
  }
  const unknown = new Set(
    followUps.map((entry) => entry.earlier).filter((id) => !earlierIds.includes(id)),
  );
  for (const id of unknown) {
    issues.push(
      `${id} is not an earlier finding: the previous review has ${earlierIds.join(", ") || "none"}`,
    );
  }
  return issues;
}

async function locationIssues(
  where: string,
  location: z.infer<typeof findingLocation>,
  read: Set<string>,
  facts: ReviewFacts,
): Promise<string[]> {
  if (!read.has(location.path)) {
    return [`${where} points at ${location.path}, which no agent read through the review tools`];
  }
  const deleted = facts.changed.some(
    (file) => file.path === location.path && file.status === "deleted",
  );
  const lines = await lineCount(facts.snapshot, deleted ? "base" : "head", location.path);
  if (lines === null)
    return [`${where}: ${location.path} does not exist at the ${deleted ? "base" : "head"} commit`];
  const issues: string[] = [];
  for (const line of [location.line, location.endLine]) {
    if (line !== undefined && line > lines)
      issues.push(`${where}: line ${line} is past the ${lines} lines of ${location.path}`);
  }
  if (location.line && location.endLine && location.endLine < location.line) {
    issues.push(`${where}: endLine ${location.endLine} is before line ${location.line}`);
  }
  return issues;
}

function specFindingIssues(
  where: string,
  finding: AgentReport["findings"][number],
  report: AgentReport,
  facts: ReviewFacts,
): string[] {
  if (!finding.requirement)
    return [`${where} is a spec finding: cite its requirement (source and quote)`];
  const { source, quote } = finding.requirement;
  const cited = facts.requirements.sources.find(
    (entry) => entry.id === source && entry.status === "retrieved",
  );
  if (!cited) return [`${where} cites ${source}, which is not a retrieved requirement source`];
  const issues: string[] = [];
  const use = report.specification?.sources.find((entry) => entry.id === source)?.assessment;
  if (use !== "applied") {
    issues.push(
      `${where} cites ${source}, assessed as ${use ?? "unassessed"}: a spec finding needs an applied source`,
    );
  }
  if (!quotedIn(quote, cited.text ?? "")) {
    issues.push(
      `${where}: "${quote.slice(0, 120)}" is not in ${source}; quote the requirement exactly (at most ${MAX_QUOTE_PARTS} parts joined by "...", each at least ${MIN_QUOTE_PART} characters)`,
    );
  }
  if (finding.severity === "blocking" && !finding.location) {
    issues.push(`${where} is blocking: point its location at the code that misses the requirement`);
  }
  return issues;
}

const STATIC_LIMIT =
  "Static inspection only: the reviewer read the code and did not install dependencies, build, run tests or scripts, or start the application.";

const STANDARD_LIMIT = /^(static inspection|no specification|ci (evidence|results))/i;

export function reportResult(
  report: AgentReport,
  { facts, reads, sessions }: { facts: ReviewFacts; reads: ReadEntry[]; sessions: string[] },
): ReviewReportFields {
  const { snapshot, requirements } = facts;
  const inspection = inspectionOf(reads, facts, report.depth);
  const sources = sourceRecords(requirements, reads, report);
  const applied = sources.some((entry) => entry.assessment?.use === "applied");
  const limitations = [STATIC_LIMIT, ...specStatements(requirements, sources, applied)];
  if (!snapshot.ci) {
    limitations.push(
      `CI results were not available: ${snapshot.ciUnavailable ?? "none could be read"}`,
    );
  }
  for (const gap of inspection.gaps) {
    limitations.push(
      `${gap.path} was ${gap.reason === "not-inspected" ? "not inspected" : gap.reason === "truncated" ? "only partly read" : `unreadable (${gap.detail ?? "binary"})`}.`,
    );
  }
  for (const limit of report.limitations) {
    if (!STANDARD_LIMIT.test(limit.trim()) && !limitations.includes(limit)) limitations.push(limit);
  }
  const urls = new Map(requirements.sources.map((entry) => [entry.id, entry.url]));
  return {
    verdict: report.verdict,
    confidence: report.confidence,
    explanation: report.explanation,
    ...(report.summary ? { summary: report.summary } : {}),
    coverage: { standards: "performed", spec: applied ? "performed" : "unavailable" },
    findings: report.findings.map((finding) => ({
      ...finding,
      ...(finding.requirement && !finding.source
        ? {
            source:
              `${finding.requirement.source} (${urls.get(finding.requirement.source) ?? "?"}): "${finding.requirement.quote}"`.slice(
                0,
                500,
              ),
          }
        : {}),
    })),
    limitations: limitations.slice(0, 50).map((limit) => limit.slice(0, 1000)),
    sessions,
    inspection: { files: inspection.files.slice(0, 2000), gaps: inspection.gaps.slice(0, 500) },
    ruleChanges: report.ruleChanges,
    externalEvidence: snapshot.ci
      ? [{ kind: "ci", source: snapshot.ci.source, summary: snapshot.ci.summary }]
      : [],
    ...(report.assessments ? { assessments: report.assessments } : {}),
    ...(sources.length > 0
      ? {
          specification: {
            ...(report.specification && applied ? { scope: report.specification.scope } : {}),
            ...(requirements.description ? { description: descriptionRecord(requirements) } : {}),
            sources,
          },
        }
      : {}),
    ...(report.contradictions?.length ? { contradictions: report.contradictions } : {}),
    ...(report.resolved?.length ? { resolved: report.resolved } : {}),
    ...(report.withdrawn?.length ? { withdrawn: report.withdrawn } : {}),
  };
}

function descriptionRecord({ description }: RetrievedRequirements) {
  if (!description) return undefined;
  return description.status === "retrieved"
    ? {
        status: "retrieved" as const,
        version: { updatedAt: description.updatedAt, sha256: description.sha256 },
      }
    : { status: "unavailable" as const, detail: description.detail };
}

function sourceRecords(
  requirements: RetrievedRequirements,
  reads: ReadEntry[],
  report: AgentReport,
): RequirementSource[] {
  const read = requirementReads(reads, requirements);
  return requirements.sources.map(({ text: _, ...source }) => {
    const assessment = report.specification?.sources.find((entry) => entry.id === source.id);
    return {
      ...source,
      ...(source.status === "retrieved" ? { read: read.get(source.id) ?? "none" } : {}),
      ...(source.status === "retrieved" && assessment
        ? { assessment: { use: assessment.assessment, detail: assessment.detail } }
        : {}),
    };
  });
}

const GENERAL_ONLY =
  "this is a general review against the repository's own rules and engineering correctness, not a spec review";

const NO_SPECIFICATION = `No specification is linked to this PR: ${GENERAL_ONLY}.`;

function specStatements(
  requirements: RetrievedRequirements,
  sources: RequirementSource[],
  applied: boolean,
): string[] {
  if (sources.length === 0) return [NO_SPECIFICATION];
  const label = (source: RequirementSource) => `${source.id} (${source.url})`;
  const statements: string[] = [];
  const retrieved = sources.filter((source) => source.status === "retrieved");
  if (retrieved.length === 0) {
    statements.push(`No linked requirement source could be read: ${GENERAL_ONLY}.`);
  } else if (!applied) {
    statements.push(
      `No linked source states requirements for this change, so no spec compliance is claimed: ${GENERAL_ONLY}.`,
    );
  } else {
    const used = retrieved.filter((source) => source.assessment?.use === "applied");
    statements.push(
      `Spec review against ${used.map(label).join(", ")} within the scope the change affects and claims to finish; requirements outside that scope were not reviewed as missing.`,
    );
  }
  for (const source of sources) {
    if (source.status === "inaccessible") {
      statements.push(
        `${label(source)} could not be read: ${source.detail}. Its requirements were not reviewed.`,
      );
      continue;
    }
    const use = source.assessment?.use;
    if (use && use !== "applied") {
      statements.push(
        `${label(source)} was not reviewed against as requirements (${use}): ${source.assessment?.detail}`,
      );
    }
    if (use === "applied" && source.version?.truncated) {
      statements.push(
        `${label(source)} was truncated at retrieval: only its first ${source.version.bytes} bytes were available.`,
      );
    } else if (use === "applied" && source.read !== "complete") {
      statements.push(
        `${label(source)} was ${source.read === "none" ? "not read" : "only partly read"} by the spec subagent.`,
      );
    }
  }
  if (requirements.description?.status === "unavailable" && retrieved.length > 0) {
    statements.push(
      `The PR description could not be read (${requirements.description.detail}), so its stated scope was not considered.`,
    );
  }
  return statements;
}
