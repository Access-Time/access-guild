import type { ReviewFinding, ReviewReport } from "@access-guild/contracts/review-report";
import type { PullRequestFile, ReviewComment } from "./github-app.ts";

/** GitHub refuses a review body over 65 536 characters; this leaves room. */
const MAX_BODY = 60_000;
const MAX_COMMENT = 16_000;

export interface RenderedReview {
  body: string;
  comments: ReviewComment[];
  /** Findings kept in the summary only: no line, or no valid inline placement for it. */
  summaryOnly: number;
}

/**
 * The head-side lines GitHub shows in each hunk of a file's patch, one set per hunk. A review
 * comment can sit only on those lines, and a range only within one hunk.
 */
function hunksOf(patch: string): Set<number>[] {
  const hunks: Set<number>[] = [];
  let line = 0;
  for (const text of patch.split("\n")) {
    const header = text.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (header) {
      line = Number(header[1]);
      hunks.push(new Set());
    } else if (hunks.length > 0 && !text.startsWith("-") && !text.startsWith("\\")) {
      hunks.at(-1)?.add(line++);
    }
  }
  return hunks;
}

/** Where a finding goes: an inline coordinate on the PR's diff, or why it has none. */
function placement(
  finding: ReviewFinding,
  files: ReadonlyMap<string, PullRequestFile>,
  truncated: boolean,
): { line: number; startLine?: number } | { why: string } {
  const location = finding.location;
  if (!location) return { why: "it names no file" };
  if (location.line === undefined) return { why: "it names no line" };
  const file = files.get(location.path);
  if (!file && truncated) {
    return {
      why: `${location.path} is not among the ${files.size} changed files GitHub lists for the PR`,
    };
  }
  if (!file) return { why: `${location.path} is not a changed file of the PR` };
  if (file.patch === undefined) return { why: `GitHub shows no diff for ${location.path}` };
  const start = location.line;
  const end = location.endLine ?? start;
  const hunks = hunksOf(file.patch);
  for (const line of [start, end]) {
    if (!hunks.some((lines) => lines.has(line))) {
      return { why: `line ${line} of ${location.path} is not in the PR's diff` };
    }
  }
  const hunk = hunks.find((lines) => lines.has(start));
  for (let line = start; line <= end; line++) {
    if (!hunk?.has(line)) {
      return {
        why: `lines ${start}-${end} of ${location.path} are not one hunk of the PR's diff`,
      };
    }
  }
  return start === end ? { line: end } : { line: end, startLine: start };
}

const clip = (text: string, max: number) =>
  text.length <= max ? text : `${text.slice(0, max - 1)}…`;

function label(finding: ReviewFinding): string {
  const axes = [finding.axis, ...(finding.merged ?? []).map((entry) => entry.axis)];
  return `**[${finding.severity} · ${[...new Set(axes)].join(" + ")}]** ${finding.title}`;
}

function grounds(finding: ReviewFinding): string[] {
  const lines: string[] = [];
  if (finding.source) lines.push(`Rule: ${finding.source}`);
  if (finding.requirement) {
    lines.push(`Requirement ${finding.requirement.source}: "${finding.requirement.quote}"`);
  }
  for (const merged of finding.merged ?? []) {
    const cite = merged.requirement
      ? ` (requirement ${merged.requirement.source}: "${merged.requirement.quote}")`
      : merged.source
        ? ` (rule: ${merged.source})`
        : "";
    lines.push(`Also found as [${merged.severity} · ${merged.axis}] ${merged.title}${cite}`);
  }
  return lines;
}

function where(finding: ReviewFinding): string {
  const location = finding.location;
  if (!location) return "";
  if (location.line === undefined) return ` (\`${location.path}\`)`;
  const range =
    location.endLine && location.endLine !== location.line ? `-${location.endLine}` : "";
  return ` (\`${location.path}:${location.line}${range}\`)`;
}

function verdictLine(report: ReviewReport): string {
  const meaning = {
    PASS: "no blocking issue was found within the coverage below",
    FAIL: "blocking findings below",
    INCOMPLETE: "required material could not be fully inspected, so this is not a full review",
  }[report.verdict];
  return `**Assessment: ${report.verdict}** (${meaning}). This is the review agent's assessment of the code, not an approval, a change request, a merge decision or a human sign-off.`;
}

interface Placed {
  finding: ReviewFinding;
  inline: boolean;
  why?: string;
}

/** How much of the cuttable content a summary keeps; the rest stays in the report on Board. */
interface Kept {
  /** How many findings, in report order, the summary lists. */
  findings: number;
  /** The most characters of the explanation the summary keeps. */
  explanation: number;
  /** Evidence details beyond the inspection count and the limitations. */
  details: boolean;
}

function axisSection(
  report: ReviewReport,
  axis: "standards" | "spec",
  placed: readonly Placed[],
  shown: number,
): string[] {
  const title = axis === "standards" ? "Standards review" : "Spec review";
  const coverage = report.coverage[axis];
  const lines = [`### ${title}`, ""];
  if (axis === "spec" && coverage === "unavailable") {
    lines.push(
      "No accessible specification: this is a general review. It does not claim compliance with any requirements.",
    );
  } else if (coverage === "not-performed") {
    lines.push(`Not performed.`);
  } else {
    const result = report.assessments?.[axis];
    lines.push(result ? `Result: **${result.verdict}**. ${result.rationale}` : "Performed.");
  }
  const own = placed.filter(({ finding }) => finding.axis === axis);
  const listed = placed.slice(0, shown).filter(({ finding }) => finding.axis === axis);
  if (own.length > 0) lines.push("");
  for (const { finding, inline, why } of listed) {
    const placement = inline ? " (inline comment)" : why ? ` (kept here: ${why})` : "";
    lines.push(`- ${label(finding)}${where(finding)}${placement}`);
    if (!inline) {
      lines.push(`  ${clip(finding.detail, 4000).replaceAll("\n", "\n  ")}`);
      for (const ground of grounds(finding)) lines.push(`  ${ground}`);
    }
  }
  const hidden = own.length - listed.length;
  if (hidden > 0) {
    lines.push(
      `- ${hidden} more ${hidden === 1 ? "finding is" : "findings are"} only in the full report on Board (cut to GitHub's size limit).`,
    );
  }
  return lines;
}

function evidenceSection(report: ReviewReport, details: boolean): string[] {
  const lines = ["### Evidence and limitations", ""];
  if (report.inspection) {
    lines.push(`- Inspected ${report.inspection.files.length} files of the reviewed snapshot.`);
  }
  for (const limitation of report.limitations) lines.push(`- ${limitation}`);
  if (!details) {
    lines.push(
      "- Further evidence (inspection gaps, rule changes, CI evidence, requirement sources, contradictions) is only in the full report on Board (cut to GitHub's size limit).",
    );
    return lines;
  }
  if (report.inspection) {
    for (const gap of report.inspection.gaps) {
      lines.push(
        `- Not fully inspected: \`${gap.path}\` (${gap.reason}${gap.detail ? `: ${gap.detail}` : ""})`,
      );
    }
  }
  for (const change of report.ruleChanges ?? []) {
    lines.push(
      `- Rule change in \`${change.path}\` (${change.change}) assessed as **${change.assessment}**: ${change.detail}`,
    );
  }
  for (const evidence of report.externalEvidence ?? []) {
    lines.push(`- CI evidence (not run by the reviewer), ${evidence.source}: ${evidence.summary}`);
  }
  for (const source of report.specification?.sources ?? []) {
    const status =
      source.status === "inaccessible"
        ? `not readable: ${source.detail ?? "no reason recorded"}`
        : `read ${source.read ?? "unknown"}${source.assessment ? `, ${source.assessment.use}: ${source.assessment.detail}` : ""}`;
    lines.push(`- Requirement source ${source.id} (${source.url}): ${status}`);
  }
  for (const contradiction of report.contradictions ?? []) {
    lines.push(`- Contradiction (${contradiction.resolution}): ${contradiction.detail}`);
  }
  return lines;
}

/**
 * The GitHub COMMENT review for an accepted report: one coherent summary (assessment, reviewed
 * commit, confidence, explanation, separate Standards and Spec results, evidence and limits) and
 * an inline comment for each finding with a valid changed-line placement. A finding without one
 * stays in the summary with the reason; none is moved to another line. A summary over GitHub's
 * limit lists fewer findings and less explanation, saying so and pointing to the full report on
 * Board. The hidden marker identifies the publication on the PR for reconciliation.
 */
export function renderReview(
  report: ReviewReport,
  context: {
    marker: string;
    taskId: string;
    files: readonly PullRequestFile[];
    /** GitHub listed only part of the PR's changed files: a file missing may still be changed. */
    filesTruncated?: boolean;
    inline: boolean;
  },
): RenderedReview {
  const files = new Map(context.files.map((file) => [file.filename, file]));
  const comments: ReviewComment[] = [];
  const placed: { finding: ReviewFinding; inline: boolean; why?: string }[] = [];
  for (const finding of report.findings) {
    const where = context.inline
      ? placement(finding, files, context.filesTruncated ?? false)
      : { why: "GitHub refused the inline placement" };
    if ("why" in where) {
      placed.push({ finding, inline: false, why: where.why });
      continue;
    }
    placed.push({ finding, inline: true });
    comments.push({
      path: finding.location?.path ?? "",
      line: where.line,
      ...(where.startLine === undefined ? {} : { startLine: where.startLine }),
      body: clip(
        [label(finding), "", finding.detail, "", ...grounds(finding)].join("\n").trim(),
        MAX_COMMENT,
      ),
    });
  }
  const { binding } = report;
  const full: Kept = {
    findings: placed.length,
    explanation: report.explanation.length,
    details: true,
  };
  const compose = (kept: Kept) => {
    const cut =
      kept.findings < full.findings || kept.explanation < full.explanation || !kept.details;
    return [
      `<!-- ${context.marker} -->`,
      `## Automated review: ${report.verdict}`,
      "",
      verdictLine(report),
      "",
      `Reviewed commit \`${binding.pullRequest.headSha}\` against base \`${binding.pullRequest.baseSha}\` (Board task ${context.taskId}, attempt \`${binding.attemptId}\`). A later push is not covered by this review.`,
      "",
      `**Confidence ${report.confidence.score}/5.** ${report.confidence.rationale}`,
      ...(cut
        ? [
            "",
            `_This summary is cut to GitHub's size limit; the full report is attached to Board task ${context.taskId}._`,
          ]
        : []),
      "",
      "### What changed",
      "",
      kept.explanation === 0
        ? "(Only in the full report on Board.)"
        : clip(report.explanation, kept.explanation),
      "",
      ...axisSection(report, "standards", placed, kept.findings),
      "",
      ...axisSection(report, "spec", placed, kept.findings),
      "",
      ...evidenceSection(report, kept.details),
    ].join("\n");
  };
  return {
    body: compose(shortest(full, (kept) => compose(kept).length <= MAX_BODY)),
    comments,
    summaryOnly: report.findings.length - comments.length,
  };
}

/**
 * The most a summary can keep within GitHub's limit, cutting the listed findings from the last
 * first, then the explanation, then the evidence details. The assessment, reviewed commit,
 * confidence, each axis's coverage and result, the inspection count and the limitations always
 * stay: the report contract's bounds keep them within GitHub's 65 536 characters on their own.
 */
function shortest(full: Kept, fits: (kept: Kept) => boolean): Kept {
  if (fits(full)) return full;
  const most = (high: number, at: (n: number) => Kept): Kept | undefined => {
    if (!fits(at(0))) return undefined;
    let [low, top] = [0, high];
    while (low < top) {
      const mid = Math.ceil((low + top) / 2);
      if (fits(at(mid))) low = mid;
      else top = mid - 1;
    }
    return at(low);
  };
  return (
    most(full.findings, (findings) => ({ ...full, findings })) ??
    most(full.explanation, (explanation) => ({ ...full, findings: 0, explanation })) ?? {
      findings: 0,
      explanation: 0,
      details: false,
    }
  );
}
