import type { EveCall } from "@access-guild/agent-runtime/eve-session";
import type { ReviewRequest } from "@access-guild/contracts";
import type { RequirementSource, ReviewFinding } from "@access-guild/contracts/review-report";
import type { ChangedFile, RepositorySnapshot } from "@access-guild/repository-snapshot";
import type {
  RetrievedRequirements,
  RetrievedSource,
} from "@access-guild/repository-snapshot/requirement-sources";
import { z } from "zod";
import type { InspectionRecord } from "./review-tools.ts";

const location = z
  .object({
    path: z.string().min(1).max(500),
    line: z.number().int().positive().optional(),
    endLine: z.number().int().positive().optional(),
  })
  .optional();

/** What the Spec pass returns; which sources exist, their versions and coverage are decided by code. */
export const specModelReport = z.object({
  verdict: z.enum(["PASS", "FAIL", "INCOMPLETE"]),
  confidence: z.object({
    score: z.number().int().min(1).max(5),
    rationale: z.string().min(1).max(4000),
  }),
  /** The requirements the PR affects and claims to finish, and what is outside that scope. */
  scope: z.string().min(1).max(4000),
  sources: z
    .array(
      z.object({
        id: z.string().min(1).max(10),
        assessment: z.enum([
          "applied",
          "context-only",
          "not-requirements",
          "ambiguous",
          "conflicting",
        ]),
        detail: z.string().min(1).max(4000),
      }),
    )
    .max(10),
  findings: z
    .array(
      z.object({
        severity: z.enum(["blocking", "note"]),
        title: z.string().min(1).max(200),
        detail: z.string().min(1).max(4000),
        location,
        requirement: z.object({
          source: z.string().min(1).max(10),
          quote: z.string().min(1).max(500),
        }),
      }),
    )
    .max(100),
  limitations: z.array(z.string().min(1).max(1000)).max(30),
});

export type SpecModelReport = z.infer<typeof specModelReport>;

export const SPEC_OUTPUT_SCHEMA = z.toJSONSchema(specModelReport) as Record<string, unknown>;

/** Comparable text: case, Markdown emphasis and whitespace do not decide whether a quote is there. */
const comparable = (text: string) =>
  text
    .toLowerCase()
    .replace(/[*_`>#|\\]/g, " ")
    .replace(/[“”]/g, '"')
    .replace(/[‘’]/g, "'")
    .replace(/\s+/g, " ")
    .trim();

/** Whether a quoted requirement is the source's own words; an ellipsis may skip text between parts. */
export function quotedIn(quote: string, text: string): boolean {
  const haystack = comparable(text);
  const parts = quote
    .split(/\.\.\.|…/)
    .map(comparable)
    .filter((part) => part.length > 0);
  if (parts.length === 0 || parts.join("").length < 8) return false;
  let from = 0;
  for (const part of parts) {
    const at = haystack.indexOf(part, from);
    if (at < 0) return false;
    from = at + part.length;
  }
  return true;
}

/** Merged coverage of [from, to) ranges reaching `total`. */
export function covers(ranges: [number, number][], start: number, total: number): boolean {
  let reached = start;
  for (const [from, to] of [...ranges].sort((a, b) => a[0] - b[0])) {
    if (from > reached) return false;
    reached = Math.max(reached, to);
    if (reached >= total) return true;
  }
  return reached >= total;
}

/** Inspection records the session's completed tool calls returned. */
export function recordsOf(calls: EveCall[]): InspectionRecord[] {
  return calls
    .filter((call) => call.outcome === "completed")
    .map((call) => (call.output as { inspection?: InspectionRecord } | undefined)?.inspection)
    .filter((record): record is InspectionRecord =>
      Boolean(record && typeof record.path === "string"),
    );
}

/** How much of each retrieved source's text the session read. */
export function requirementReads(
  calls: EveCall[],
  sources: RetrievedSource[],
): Map<string, "complete" | "partial" | "none"> {
  const records = recordsOf(calls).filter((record) => record.scope === "requirement");
  const reads = new Map<string, "complete" | "partial" | "none">();
  for (const source of sources) {
    const own = records.filter((record) => record.path === source.id);
    const total = source.text?.length ?? 0;
    reads.set(
      source.id,
      own.length === 0
        ? "none"
        : total === 0 ||
            covers(
              own.map((r) => [r.from, r.to]),
              0,
              total,
            )
          ? "complete"
          : "partial",
    );
  }
  return reads;
}

const retrievedOf = (requirements: RetrievedRequirements) =>
  requirements.sources.filter((source) => source.status === "retrieved");

/** Problems with a Spec pass answer the same session is asked once to correct. */
export function specIssues(model: SpecModelReport, requirements: RetrievedRequirements): string[] {
  const issues: string[] = [];
  const retrieved = retrievedOf(requirements);
  const byId = new Map(retrieved.map((source) => [source.id, source]));
  const assessed = new Map<string, SpecModelReport["sources"][number]>();
  for (const entry of model.sources) {
    if (!byId.has(entry.id)) {
      issues.push(
        `sources assesses ${entry.id}, which is not a retrieved requirement source (assess only ${[...byId.keys()].join(", ")})`,
      );
    } else if (assessed.has(entry.id)) {
      issues.push(`sources assesses ${entry.id} twice`);
    }
    assessed.set(entry.id, entry);
  }
  for (const id of byId.keys()) {
    if (!assessed.has(id)) issues.push(`requirement source ${id} is not assessed in sources`);
  }
  const applied = [...assessed.values()].some((entry) => entry.assessment === "applied");
  for (const finding of model.findings) {
    const where = `finding "${finding.title.slice(0, 80)}"`;
    const { source, quote } = finding.requirement;
    const cited = byId.get(source);
    const use = assessed.get(source)?.assessment;
    if (!cited) {
      issues.push(`${where} cites ${source}, which is not a retrieved requirement source`);
      continue;
    }
    if (use !== "applied" && use !== "context-only") {
      issues.push(
        `${where} cites ${source}, which you assessed as ${use ?? "unassessed"}: cite a source you apply`,
      );
    }
    if (!quotedIn(quote, cited.text ?? "")) {
      issues.push(
        `${where}: the quote "${quote.slice(0, 120)}" is not in ${source}'s text; quote the requirement exactly as ${source} states it`,
      );
    }
    if (finding.severity === "blocking" && !finding.location) {
      issues.push(
        `${where} is blocking but has no location: point it at the code that misses the requirement`,
      );
    }
  }
  if (!applied && model.findings.length > 0) {
    issues.push("findings need a requirement source you assess as applied; none is");
  }
  const blocking = model.findings.some((finding) => finding.severity === "blocking");
  if (model.verdict === "FAIL" && !blocking) issues.push("a FAIL verdict needs a blocking finding");
  if (model.verdict === "PASS" && blocking)
    issues.push("a PASS verdict cannot keep blocking findings");
  return issues;
}

/** The report's findings from a Spec pass: each on the Spec axis, citing its source and requirement. */
export function specFindings(
  model: SpecModelReport,
  requirements: RetrievedRequirements,
): ReviewFinding[] {
  const urls = new Map(requirements.sources.map((source) => [source.id, source.url]));
  return model.findings.map((finding) => ({
    axis: "spec",
    severity: finding.severity,
    title: finding.title,
    detail: finding.detail,
    ...(finding.location
      ? {
          location: {
            path: finding.location.path,
            ...(finding.location.line ? { line: finding.location.line } : {}),
            ...(finding.location.endLine ? { endLine: finding.location.endLine } : {}),
          },
        }
      : {}),
    source:
      `${finding.requirement.source} (${urls.get(finding.requirement.source) ?? "?"}): "${finding.requirement.quote}"`.slice(
        0,
        500,
      ),
    requirement: { source: finding.requirement.source, quote: finding.requirement.quote },
  }));
}

/** Every source's report record: version and, after a Spec pass, what it read and how it judged it. */
export function sourceRecords(
  requirements: RetrievedRequirements,
  spec: { model: SpecModelReport; calls: EveCall[] } | null,
): RequirementSource[] {
  const reads = spec ? requirementReads(spec.calls, retrievedOf(requirements)) : new Map();
  return requirements.sources.map(({ text: _, ...source }) => {
    const assessment = spec?.model.sources.find((entry) => entry.id === source.id);
    return {
      ...source,
      ...(source.status === "retrieved" && spec ? { read: reads.get(source.id) ?? "none" } : {}),
      ...(source.status === "retrieved" && assessment
        ? { assessment: { use: assessment.assessment, detail: assessment.detail } }
        : {}),
    };
  });
}

const describeSource = (source: RetrievedSource) =>
  source.status === "retrieved"
    ? `- ${source.id}: ${source.kind} ${source.url}${source.version?.title ? ` "${source.version.title}"` : ""} (retrieved; ${source.text?.length ?? 0} characters${source.version?.truncated ? "; TRUNCATED at retrieval, only its start is available" : ""}${source.version?.revision ? `; ${source.version.revision}` : ""})`
    : `- ${source.id}: ${source.kind} ${source.url} (could not be read: ${source.detail}; its content is unknown)`;

const describeFile = (file: ChangedFile) =>
  `- ${file.path} (${file.status}${file.oldPath ? ` from ${file.oldPath}` : ""}; ${file.readability})`;

/** The Spec pass's opening message: the same snapshot, its changed files and the requirement sources. */
export function specBrief(
  request: ReviewRequest,
  snapshot: RepositorySnapshot,
  attemptId: string,
  changed: ChangedFile[],
  requirements: RetrievedRequirements,
): string {
  const { pullRequest, repository } = request;
  const description = requirements.description;
  return [
    `Spec pass of review attempt ${attemptId}: ${repository.fullName} pull request #${pullRequest.number}.`,
    `Head commit ${snapshot.headSha}; target branch ${snapshot.baseRef} at ${snapshot.baseSha}; merge base ${snapshot.mergeBase}.`,
    "Review this change against its linked requirements only. A separate, independent pass reviews project rules and engineering correctness.",
    "",
    `Changed files (${changed.length}):`,
    ...changed.slice(0, 300).map(describeFile),
    ...(changed.length > 300
      ? [`- ... and ${changed.length - 300} more (list_changed_files)`]
      : []),
    "",
    description?.status === "retrieved"
      ? `The pull request's description (author-stated intent, not a requirement) is "PR" (updated ${description.updatedAt}).`
      : `The pull request's description could not be read${description ? `: ${description.detail}` : ""}.`,
    "Requirement sources the PR identifies (read with read_requirement_source):",
    ...requirements.sources.map(describeSource),
    "",
    "Read the description and every retrieved source in full, decide the scope (the requirements this change affects and what the PR claims to finish), assess every retrieved source, read the code that implements the in-scope requirements, then return the Spec report.",
  ].join("\n");
}

export function specCorrection(issues: string[]): string {
  return [
    "Your Spec report cannot be accepted yet:",
    ...issues.slice(0, 20).map((issue) => `- ${issue}`),
    "",
    "Read anything you still need with the review tools, fix these points, and return the complete Spec report again. Quote requirements exactly as their source states them, assess every retrieved source in sources, and point findings only at files you read and lines that exist.",
  ].join("\n");
}
