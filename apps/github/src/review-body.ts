import type {
  ReviewFinding,
  ReviewReport,
  ReviewWalkthrough,
} from "@access-guild/contracts/review-report";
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
  return `**[${finding.severity} · ${[...new Set(axes)].join(" + ")}]** ${safe(finding.title)}`;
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

/**
 * Model-written text made safe to post: an `@` outside code no longer mentions anyone, and raw
 * HTML outside code is shown as text, so it cannot open or close the comment's own sections.
 * Code fences and inline code stay as written: nothing in them pings or renders as HTML.
 */
export function safe(text: string): string {
  return text
    .split(/(^\s*```[\s\S]*?^\s*```[^\n]*$|`[^`\n]+`)/m)
    .map((part, index) =>
      index % 2 === 1
        ? part
        : part.replaceAll("<", "&lt;").replace(/(^|[^\w])@(?=[A-Za-z0-9])/g, "$1@\u200b"),
    )
    .join("");
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** The review's first line: its verdict, as an approval or not, and the short reason. */
function headline(report: ReviewReport): string {
  const blocking = report.findings.filter((finding) => finding.severity === "blocking");
  const notes = report.findings.filter((finding) => finding.severity !== "blocking");
  if (report.verdict === "PASS") {
    if (notes.length === 0) return "## ✅ Approved";
    return notes.length === 1
      ? `## ✅ Approved, with notes: ${safe(notes[0]?.title ?? "")}`
      : `## ✅ Approved, with ${plural(notes.length, "note", "notes")}`;
  }
  if (report.verdict === "FAIL") {
    return blocking.length === 1
      ? `## ❌ Failed: ${safe(blocking[0]?.title ?? "")}`
      : `## ❌ Failed: ${plural(blocking.length, "blocking issue", "blocking issues")}`;
  }
  const gaps = report.inspection?.gaps ?? [];
  const [gap] = gaps;
  return gap === undefined
    ? "## ⚠️ Incomplete: required material could not be fully inspected"
    : gaps.length === 1
      ? `## ⚠️ Incomplete: \`${gap.path}\` could not be fully read`
      : `## ⚠️ Incomplete: ${gaps.length} files could not be fully read`;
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
  /** Evidence details beyond the inspection count and the limitations. */
  details: boolean;
}

/** One list of findings (Issues: blocking; Notes: the rest), in report order, cut to `shown`. */
function findingSection(
  heading: string,
  placed: readonly Placed[],
  shown: number,
  blocking: boolean,
): string[] {
  const own = placed.filter(({ finding }) => (finding.severity === "blocking") === blocking);
  if (own.length === 0) return [];
  const listed = placed
    .slice(0, shown)
    .filter(({ finding }) => (finding.severity === "blocking") === blocking);
  const lines = [`### ${heading}`, ""];
  for (const { finding, inline, why } of listed) {
    const placement = inline ? " (inline comment)" : why ? ` (kept here: ${why})` : "";
    lines.push(`- ${label(finding)}${where(finding)}${placement}`);
    if (!inline) {
      lines.push(`  ${safe(clip(finding.detail, 4000)).replaceAll("\n", "\n  ")}`);
      for (const ground of grounds(finding)) lines.push(`  ${safe(ground)}`);
    }
  }
  const hidden = own.length - listed.length;
  if (hidden > 0) {
    lines.push(
      `- ${hidden} more ${hidden === 1 ? "finding is" : "findings are"} only in the full report on Board (cut to GitHub's size limit).`,
    );
  }
  return [...lines, ""];
}

/** One line on the Spec review: performed with its result, a general review, or not performed. */
function specLine(report: ReviewReport): string {
  if (report.coverage.spec === "unavailable") return "_No linked spec: general review._";
  if (report.coverage.spec === "not-performed") return "_Spec review not performed._";
  const result = report.assessments?.spec;
  return result
    ? `_Spec review: **${result.verdict}**. ${safe(result.rationale)}_`
    : "_Spec review performed._";
}

function evidenceSection(report: ReviewReport, details: boolean): string[] {
  const lines = ["<details><summary>Evidence and limitations</summary>", ""];
  if (report.inspection) {
    lines.push(`- Inspected ${report.inspection.files.length} files of the reviewed snapshot.`);
  }
  for (const limitation of report.limitations) lines.push(`- ${safe(limitation)}`);
  if (!details) {
    lines.push(
      "- Further evidence (inspection gaps, rule changes, CI evidence, requirement sources, contradictions) is only in the full report on Board (cut to GitHub's size limit).",
    );
    return [...lines, "", "</details>"];
  }
  if (report.inspection) {
    for (const gap of report.inspection.gaps) {
      lines.push(
        `- Not fully inspected: \`${gap.path}\` (${gap.reason}${gap.detail ? `: ${safe(gap.detail)}` : ""})`,
      );
    }
  }
  for (const change of report.ruleChanges ?? []) {
    lines.push(
      `- Rule change in \`${change.path}\` (${change.change}) assessed as **${change.assessment}**: ${safe(change.detail)}`,
    );
  }
  for (const evidence of report.externalEvidence ?? []) {
    lines.push(
      `- CI evidence (not run by the reviewer), ${safe(evidence.source)}: ${safe(evidence.summary)}`,
    );
  }
  for (const source of report.specification?.sources ?? []) {
    const status =
      source.status === "inaccessible"
        ? `not readable: ${source.detail ?? "no reason recorded"}`
        : `read ${source.read ?? "unknown"}${source.assessment ? `, ${source.assessment.use}: ${source.assessment.detail}` : ""}`;
    lines.push(`- Requirement source ${source.id} (${source.url}): ${safe(status)}`);
  }
  for (const contradiction of report.contradictions ?? []) {
    lines.push(`- Contradiction (${contradiction.resolution}): ${safe(contradiction.detail)}`);
  }
  return [...lines, "", "</details>"];
}

/**
 * The GitHub review for an accepted report (APPROVE for a PASS, COMMENT otherwise): a headline
 * with the verdict and its short reason, the confidence with the review's summary, the blocking
 * issues and the notes, one line on the Spec review, and the evidence and limits folded away;
 * plus an inline comment for each finding with a valid changed-line placement. A finding without
 * one stays in the summary with the reason; none is moved to another line. A summary over
 * GitHub's limit lists fewer findings, then drops evidence details, saying so and pointing to the
 * full report on Board. How the change works is the walkthrough's, a comment of its own. The
 * hidden marker identifies the publication on the PR for reconciliation.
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
  const placed: Placed[] = [];
  for (const finding of report.findings) {
    const at = context.inline
      ? placement(finding, files, context.filesTruncated ?? false)
      : { why: "GitHub refused the inline placement" };
    if ("why" in at) {
      placed.push({ finding, inline: false, why: at.why });
      continue;
    }
    placed.push({ finding, inline: true });
    comments.push({
      path: finding.location?.path ?? "",
      line: at.line,
      ...(at.startLine === undefined ? {} : { startLine: at.startLine }),
      body: clip(
        safe([label(finding), "", finding.detail, "", ...grounds(finding)].join("\n").trim()),
        MAX_COMMENT,
      ),
    });
  }
  const full: Kept = { findings: placed.length, details: true };
  const compose = (kept: Kept) => {
    const cut = kept.findings < full.findings || !kept.details;
    return [
      `<!-- ${context.marker} -->`,
      headline(report),
      `### Confidence ${report.confidence.score}/5`,
      ...(report.summary ? [`<sub>${safe(report.summary)}</sub>`] : []),
      "",
      ...(cut
        ? [
            `_This review is cut to GitHub's size limit; the full report is attached to Board task ${context.taskId}._`,
            "",
          ]
        : []),
      ...findingSection("Issues", placed, kept.findings, true),
      ...findingSection("Notes", placed, kept.findings, false),
      specLine(report),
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
 * first, then the evidence details. The headline, confidence, summary, Spec line, inspection
 * count and limitations always stay: the report contract's bounds keep them within GitHub's
 * 65 536 characters on their own.
 */
function shortest(full: Kept, fits: (kept: Kept) => boolean): Kept {
  if (fits(full)) return full;
  if (!fits({ ...full, findings: 0 })) return { findings: 0, details: false };
  let [low, top] = [0, full.findings];
  while (low < top) {
    const mid = Math.ceil((low + top) / 2);
    if (fits({ ...full, findings: mid })) low = mid;
    else top = mid - 1;
  }
  return { ...full, findings: low };
}

/** Identifies the PR's one walkthrough comment, which each new head's publication updates. */
export function walkthroughMarker(repository: string, pullRequest: number): string {
  return `access-guild:pr-walkthrough repository=${repository} pr=${pullRequest}`;
}

/**
 * The walkthrough comment: the explainer's account of how the change works, for people, posted
 * before the review and apart from it. Evidence comes from the report's CI evidence, never from
 * the model: nothing was run by the agents.
 */
export function renderWalkthrough(
  walkthrough: ReviewWalkthrough,
  report: ReviewReport,
  marker: string,
): string {
  const head = report.binding.pullRequest.headSha;
  const ci = report.externalEvidence ?? [];
  return [
    `<!-- ${marker} -->`,
    "### 🧭 What this PR does",
    `<sub>The explainer agent's reading of the diff at \`${head.slice(0, 7)}\`, updated for each new head. Nothing was run.</sub>`,
    "",
    "#### What changed and why",
    "",
    safe(walkthrough.changed),
    "",
    "#### How it works",
    "",
    safe(walkthrough.works),
    "",
    "#### Evidence",
    "",
    ...(ci.length > 0
      ? ci.map(
          (entry) => `- CI (not run by the agents), ${safe(entry.source)}: ${safe(entry.summary)}`,
        )
      : ["- No CI results were available for this head."]),
    ...(walkthrough.risks ? ["", "#### Risks and follow-up", "", safe(walkthrough.risks)] : []),
  ].join("\n");
}
