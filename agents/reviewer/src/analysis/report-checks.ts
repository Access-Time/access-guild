import type { ReviewInspection } from "@access-guild/contracts/review-report";
import {
  type ChangedFile,
  lineCount,
  type ProjectRule,
  type RepositorySnapshot,
} from "@access-guild/repository-snapshot";
import type { RetrievedRequirements } from "@access-guild/repository-snapshot/requirement-sources";
import { z } from "zod";
import type { ReadEntry } from "../workspace/review-repository.ts";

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
    walkthrough: z
      .object({ changed: text(), works: text(8000), risks: text().optional() })
      .strict()
      .optional(),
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
          })
          .strict(),
      )
      .max(100),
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

export const AGENT_REPORT_SCHEMA = z.toJSONSchema(agentReport) as Record<string, unknown>;

export interface ReviewFacts {
  snapshot: RepositorySnapshot;
  changed: ChangedFile[];
  rules: ProjectRule[];
  requirements: RetrievedRequirements;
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

export function covers(ranges: [number, number][], start: number, total: number): boolean {
  let reached = start;
  for (const [from, to] of [...ranges].sort((a, b) => a[0] - b[0])) {
    if (from > reached) return false;
    reached = Math.max(reached, to);
    if (reached >= total) return true;
  }
  return reached >= total;
}

type Coverage = "complete" | "partial" | "none";

function coverageOf(reads: ReadEntry[], path: string, scope: ReadEntry["scope"]): Coverage {
  const own = reads.filter((read) => read.path === path && read.scope === scope);
  if (own.length === 0) return "none";
  const total = own[0]?.total ?? 0;
  const complete =
    scope === "diff" || scope === "requirement"
      ? covers(
          own.map((read) => [read.from, read.to]),
          0,
          total,
        )
      : total === 0 ||
        covers(
          own.map((read) => [read.from, read.to + 1]),
          1,
          total + 1,
        );
  return complete ? "complete" : "partial";
}

export function requirementReads(reads: ReadEntry[], requirements: RetrievedRequirements) {
  const bySpec = reads.filter((read) => read.agent === "spec");
  return new Map(
    requirements.sources
      .filter((source) => source.status === "retrieved")
      .map((source) => [source.id, coverageOf(bySpec, source.id, "requirement")]),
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
      coverageOf(own, file.path, "diff"),
      coverageOf(own, file.path, file.status === "deleted" ? "base" : "head"),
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
        coverageOf(own, rule.path, "base"),
        ...(rule.changedByPr ? [] : [coverageOf(own, rule.path, "head")]),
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
