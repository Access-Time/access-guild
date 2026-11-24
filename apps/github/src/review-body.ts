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
): { line: number; startLine?: number } | { why: string } {
  const location = finding.location;
  if (!location) return { why: "it names no file" };
  if (location.line === undefined) return { why: "it names no line" };
  const file = files.get(location.path);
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

function axisSection(
  report: ReviewReport,
  axis: "standards" | "spec",
  findings: readonly { finding: ReviewFinding; inline: boolean; why?: string }[],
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
  const own = findings.filter(({ finding }) => finding.axis === axis);
  if (own.length > 0) lines.push("");
  for (const { finding, inline, why } of own) {
    const placed = inline ? " (inline comment)" : why ? ` (kept here: ${why})` : "";
    lines.push(`- ${label(finding)}${where(finding)}${placed}`);
    if (!inline) {
      lines.push(`  ${clip(finding.detail, 4000).replaceAll("\n", "\n  ")}`);
      for (const ground of grounds(finding)) lines.push(`  ${ground}`);
    }
  }
  return lines;
}

function evidenceSection(report: ReviewReport): string[] {
  const lines = ["### Evidence and limitations", ""];
  if (report.inspection) {
    lines.push(`- Inspected ${report.inspection.files.length} files of the reviewed snapshot.`);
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
  for (const limitation of report.limitations) lines.push(`- ${limitation}`);
  return lines;
}

/**
 * The GitHub COMMENT review for an accepted report: one coherent summary (assessment, reviewed
 * commit, confidence, explanation, separate Standards and Spec results, evidence and limits) and
 * an inline comment for each finding with a valid changed-line placement. A finding without one
 * stays in the summary with the reason; none is moved to another line or dropped. The hidden
 * marker identifies the publication on the PR for reconciliation.
 */
export function renderReview(
  report: ReviewReport,
  context: { marker: string; taskId: string; files: readonly PullRequestFile[]; inline: boolean },
): RenderedReview {
  const files = new Map(context.files.map((file) => [file.filename, file]));
  const comments: ReviewComment[] = [];
  const placed: { finding: ReviewFinding; inline: boolean; why?: string }[] = [];
  for (const finding of report.findings) {
    const where = context.inline
      ? placement(finding, files)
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
  const lines = [
    `<!-- ${context.marker} -->`,
    `## Automated review: ${report.verdict}`,
    "",
    verdictLine(report),
    "",
    `Reviewed commit \`${binding.pullRequest.headSha}\` against base \`${binding.pullRequest.baseSha}\` (Board task ${context.taskId}, attempt \`${binding.attemptId}\`). A later push is not covered by this review.`,
    "",
    `**Confidence ${report.confidence.score}/5.** ${report.confidence.rationale}`,
    "",
    "### What changed",
    "",
    report.explanation,
    "",
    ...axisSection(report, "standards", placed),
    "",
    ...axisSection(report, "spec", placed),
    "",
    ...evidenceSection(report),
  ];
  let body = lines.join("\n");
  if (body.length > MAX_BODY) {
    body = `${body.slice(0, MAX_BODY)}\n\n…(cut to GitHub's limit; the full report is attached to Board task ${context.taskId})`;
  }
  return { body, comments, summaryOnly: report.findings.length - comments.length };
}
