import type { ReviewContradiction, ReviewFinding } from "@access-guild/contracts/review-report";
import { z } from "zod";

/**
 * What synthesis returns: the explanation and confidence for the whole change, which findings of
 * the two passes are the same problem, and where findings or evidence disagree. It cannot remove a
 * finding or change its severity; the verdict is decided by code from what the passes found.
 */
export const synthesisModelReport = z.object({
  explanation: z.string().min(1).max(4000),
  summary: z.string().min(1).max(600).optional(),
  confidence: z.object({
    score: z.number().int().min(1).max(5),
    rationale: z.string().min(1).max(4000),
  }),
  merges: z
    .array(
      z.object({
        keep: z.string().min(1).max(10),
        duplicates: z.array(z.string().min(1).max(10)).min(1).max(10),
        detail: z.string().min(1).max(1000).optional(),
      }),
    )
    .max(50),
  contradictions: z
    .array(
      z.object({
        findings: z.array(z.string().min(1).max(10)).max(10),
        detail: z.string().min(1).max(4000),
        resolution: z.enum(["resolved", "unresolved"]),
      }),
    )
    .max(20),
  limitations: z.array(z.string().min(1).max(1000)).max(30),
});

export type SynthesisModelReport = z.infer<typeof synthesisModelReport>;

export const SYNTHESIS_OUTPUT_SCHEMA = z.toJSONSchema(synthesisModelReport) as Record<
  string,
  unknown
>;

/** Findings of both passes under the ids synthesis sees: `S1...` Standards, `P1...` Spec. */
export function labelled(standards: ReviewFinding[], spec: ReviewFinding[]) {
  return new Map<string, ReviewFinding>([
    ...standards.map((finding, index): [string, ReviewFinding] => [`S${index + 1}`, finding]),
    ...spec.map((finding, index): [string, ReviewFinding] => [`P${index + 1}`, finding]),
  ]);
}

/** Problems with a synthesis answer the same session is asked once to correct. */
export function synthesisIssues(
  model: SynthesisModelReport,
  findings: Map<string, ReviewFinding>,
): string[] {
  const issues: string[] = [];
  const used = new Set<string>();
  const known = (id: string) => {
    if (findings.has(id)) return true;
    issues.push(`${id} is not a finding id (use ${[...findings.keys()].join(", ")})`);
    return false;
  };
  for (const merge of model.merges) {
    if (!known(merge.keep)) continue;
    const keep = findings.get(merge.keep) as ReviewFinding;
    for (const id of [merge.keep, ...merge.duplicates]) {
      if (used.has(id)) issues.push(`${id} appears in more than one merge`);
      used.add(id);
    }
    for (const id of merge.duplicates) {
      if (!known(id)) continue;
      const duplicate = findings.get(id) as ReviewFinding;
      if (id === merge.keep) issues.push(`${id} cannot be merged into itself`);
      if (duplicate.severity === "blocking" && keep.severity !== "blocking") {
        issues.push(
          `${id} is blocking and cannot be merged into ${merge.keep}, a note: keep the blocking finding`,
        );
      }
      if (duplicate.location && keep.location && duplicate.location.path !== keep.location.path) {
        issues.push(
          `${id} and ${merge.keep} are in different files, so they are not the same finding`,
        );
      }
    }
  }
  for (const contradiction of model.contradictions) {
    for (const id of contradiction.findings) known(id);
  }
  return issues;
}

/**
 * Applies synthesis: duplicates fold into the finding they repeat, which keeps each one's axis,
 * severity and citation; every other finding stays as the pass reported it.
 */
export function synthesized(
  model: SynthesisModelReport,
  findings: Map<string, ReviewFinding>,
): { findings: ReviewFinding[]; contradictions: ReviewContradiction[] } {
  const folded = new Map<string, string[]>();
  const duplicates = new Set<string>();
  for (const merge of model.merges) {
    folded.set(merge.keep, [...(folded.get(merge.keep) ?? []), ...merge.duplicates]);
    for (const id of merge.duplicates) duplicates.add(id);
  }
  const result: ReviewFinding[] = [];
  for (const [id, finding] of findings) {
    if (duplicates.has(id)) continue;
    const merged = (folded.get(id) ?? [])
      .map((other) => findings.get(other))
      .filter((other): other is ReviewFinding => Boolean(other))
      .map((other) => ({
        axis: other.axis,
        severity: other.severity,
        title: other.title,
        ...(other.source ? { source: other.source } : {}),
        ...(other.requirement ? { requirement: other.requirement } : {}),
      }));
    result.push(merged.length > 0 ? { ...finding, merged } : finding);
  }
  return {
    findings: result,
    contradictions: model.contradictions.map((contradiction) => ({
      findings: contradiction.findings.map((id) => (findings.get(id)?.title ?? id).slice(0, 200)),
      detail: contradiction.detail,
      resolution: contradiction.resolution,
    })),
  };
}

const describe = (id: string, finding: ReviewFinding) =>
  [
    `${id} [${finding.severity}] ${finding.title}`,
    finding.location
      ? `  at ${finding.location.path}${finding.location.line ? `:${finding.location.line}` : ""}${finding.location.endLine ? `-${finding.location.endLine}` : ""}`
      : "  (no location)",
    finding.source ? `  rests on: ${finding.source}` : "",
    `  ${finding.detail}`,
  ]
    .filter(Boolean)
    .join("\n");

export interface PassSummary {
  verdict: string;
  rationale: string;
  findings: ReviewFinding[];
}

/** Synthesis's opening message: both passes' results over the same snapshot, as data. */
export function synthesisBrief(input: {
  attemptId: string;
  headSha: string;
  standards: PassSummary & { explanation: string };
  spec: PassSummary & { scope: string };
  findings: Map<string, ReviewFinding>;
}): string {
  const { findings } = input;
  const ids = (prefix: string) => [...findings.keys()].filter((id) => id.startsWith(prefix));
  return [
    `Synthesis of review attempt ${input.attemptId}. Two independent passes reviewed the same snapshot (head ${input.headSha}).`,
    "",
    `Standards pass: ${input.standards.verdict}. ${input.standards.rationale}`,
    `Its explanation: ${input.standards.explanation}`,
    ...(ids("S").length > 0
      ? ids("S").map((id) => describe(id, findings.get(id) as ReviewFinding))
      : ["(no findings)"]),
    "",
    `Spec pass: ${input.spec.verdict}. ${input.spec.rationale}`,
    `Its scope: ${input.spec.scope}`,
    ...(ids("P").length > 0
      ? ids("P").map((id) => describe(id, findings.get(id) as ReviewFinding))
      : ["(no findings)"]),
    "",
    "Return the explanation and confidence for the whole change, merge findings that are the same problem, and record findings or evidence that disagree, checking them with the review tools where you can. You cannot drop a finding or change its severity.",
  ].join("\n");
}

export function synthesisCorrection(issues: string[]): string {
  return [
    "Your synthesis cannot be accepted yet:",
    ...issues.slice(0, 20).map((issue) => `- ${issue}`),
    "",
    "Fix these points and return the complete synthesis again. Merge only findings that are the same problem; a blocking finding can only be kept or merged into another blocking finding.",
  ].join("\n");
}
