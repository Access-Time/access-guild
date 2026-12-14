import type { ReviewFinding, StoredReviewReport } from "@access-guild/contracts/review-report";
import type { WalkthroughReport } from "@access-guild/contracts/walkthrough-report";
import type { PullRequestFile, ReviewComment } from "../github/github-app.ts";

const MAX_BODY = 60_000;
const MAX_COMMENT = 16_000;
const GITHUB_COMMENT_MAX = 65_536;
const BODY_CUT = "*The walkthrough was cut here to fit GitHub's comment limit.*";

export interface RenderedReview {
  body: string;
  comments: ReviewComment[];
  summaryOnly: number;
}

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
      why: `${safeInline(location.path)} is not among the ${files.size} changed files GitHub lists for the PR`,
    };
  }
  if (!file) return { why: `${safeInline(location.path)} is not a changed file of the PR` };
  if (file.patch === undefined)
    return { why: `GitHub shows no diff for ${safeInline(location.path)}` };
  const start = location.line;
  const end = location.endLine ?? start;
  const hunks = hunksOf(file.patch);
  for (const line of [start, end]) {
    if (!hunks.some((lines) => lines.has(line))) {
      return { why: `line ${line} of ${safeInline(location.path)} is not in the PR's diff` };
    }
  }
  const hunk = hunks.find((lines) => lines.has(start));
  for (let line = start; line <= end; line++) {
    if (!hunk?.has(line)) {
      return {
        why: `lines ${start}-${end} of ${safeInline(location.path)} are not one hunk of the PR's diff`,
      };
    }
  }
  return start === end ? { line: end } : { line: end, startLine: start };
}

const clip = (text: string, max: number) =>
  text.length <= max ? text : `${text.slice(0, max - 1)}…`;

function label(finding: ReviewFinding): string {
  const axes = [finding.axis, ...(finding.merged ?? []).map((entry) => entry.axis)];
  return `**[${finding.severity} · ${[...new Set(axes)].join(" + ")}]** ${safeInline(finding.title)}`;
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
  return lines.map(safeInline);
}

function where(finding: ReviewFinding): string {
  const location = finding.location;
  if (!location) return "";
  if (location.line === undefined) return ` (${code(location.path)})`;
  const range =
    location.endLine && location.endLine !== location.line ? `-${location.endLine}` : "";
  return ` (${code(`${location.path}:${location.line}${range}`)})`;
}

export function safe(text: string): string {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const out: string[] = [];
  for (let at = 0; at < lines.length; at++) {
    const close = closingFence(lines, at);
    if (close === undefined) {
      out.push(safeLine(lines[at] ?? ""));
    } else {
      out.push(...lines.slice(at, close + 1));
      at = close;
    }
  }
  return out.join("\n");
}

export function safeInline(text: string): string {
  return safe(oneLine(text));
}

export function code(text: string): string {
  const content = oneLine(text);
  if (content.includes("|") || content.trim() === "") return safeInline(content);
  const longest = Math.max(0, ...(content.match(/`+/g) ?? []).map((run) => run.length));
  const ticks = "`".repeat(longest + 1);
  const pad = content.startsWith("`") || content.endsWith("`") ? " " : "";
  return `${ticks}${pad}${content}${pad}${ticks}`;
}

const oneLine = (text: string) => text.replace(/[ \t]*(?:\r\n?|\n)[ \t]*/g, " ");

function closingFence(lines: readonly string[], open: number): number | undefined {
  const opener = /^( {0,3})(`{3,}|~{3,})(.*)$/.exec(lines[open] ?? "");
  if (!opener) return undefined;
  const [, indent = "", fence = "", info = ""] = opener;
  if (fence.startsWith("`") && info.includes("`")) return undefined;
  for (let at = open + 1; at < lines.length; at++) {
    const line = lines[at] ?? "";
    if (/^[ \t]*$/.test(line)) continue;
    if (!line.startsWith(indent)) return undefined;
    const closer = /^([ \t]*)(`+|~+)[ \t]*$/.exec(line);
    if (!closer) continue;
    const [, before = "", run = ""] = closer;
    if (run[0] !== fence[0] || run.length < fence.length) continue;
    if (before === indent) return at;
    if (/^ *$/.test(before) && before.length > indent.length + 3) continue;
    return undefined;
  }
  return undefined;
}

const BEFORE_SPAN = new Set(["(", "[", "{", '"', "'", "*", "_", "~", "|"]);

function codeSpans(line: string): [number, number][] {
  const runs = [...line.matchAll(/`+/g)].map((run) => ({
    start: run.index,
    end: run.index + run[0].length,
  }));
  const spans: [number, number][] = [];
  for (let at = 0; at < runs.length; at++) {
    const open = runs[at];
    if (!open) continue;
    const length = open.end - open.start;
    const close = runs.findIndex((run, index) => index > at && run.end - run.start === length);
    const closing = runs[close];
    if (!closing) continue;
    const word = line.slice(0, open.start).split(/[ \t]/).at(-1) ?? "";
    const content = line.slice(open.end, closing.start);
    if ([...word].every((char) => BEFORE_SPAN.has(char)) && !content.includes("|")) {
      spans.push([open.start, closing.end]);
      at = close;
    }
  }
  return spans;
}

function safeLine(line: string): string {
  let out = "";
  let from = 0;
  for (const [start, end] of codeSpans(line)) {
    out += safeText(line.slice(from, start)) + line.slice(start, end);
    from = end;
  }
  out += safeText(line.slice(from));
  return out.replace(/^([ \t]*)~(?=~~)/, "$1&#126;");
}

function safeText(text: string): string {
  return text.replace(
    /&(?=#\d{1,7};|#[xX][\dA-Fa-f]{1,6};|[A-Za-z][A-Za-z\d]{1,31};)|<|`|@(?=[A-Za-z\d])/g,
    (match) =>
      match === "&" ? "&amp;" : match === "<" ? "&lt;" : match === "`" ? "&#96;" : "@\u200b",
  );
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

const MERGE_ADVICE = [
  "do not merge",
  "do not merge yet",
  "merge with care",
  "safe to merge; read the notes",
  "safe to merge",
];

function headline(report: StoredReviewReport): string {
  const blocking = report.findings.filter((finding) => finding.severity === "blocking");
  const notes = report.findings.filter((finding) => finding.severity !== "blocking");
  if (report.verdict === "PASS") {
    if (notes.length === 0) return "## ✅ Approved";
    return notes.length === 1
      ? `## ✅ Approved, with notes: ${safeInline(notes[0]?.title ?? "")}`
      : `## ✅ Approved, with ${plural(notes.length, "note", "notes")}`;
  }
  if (report.verdict === "FAIL") {
    return blocking.length === 1
      ? `## ❌ Failed: ${safeInline(blocking[0]?.title ?? "")}`
      : `## ❌ Failed: ${plural(blocking.length, "blocking issue", "blocking issues")}`;
  }
  const gaps = report.inspection?.gaps ?? [];
  const [gap] = gaps;
  return gap === undefined
    ? "## ⚠️ Incomplete: required material could not be fully inspected"
    : gaps.length === 1
      ? `## ⚠️ Incomplete: ${code(gap.path)} could not be fully read`
      : `## ⚠️ Incomplete: ${gaps.length} files could not be fully read`;
}

function commentBody(finding: ReviewFinding): string {
  const ground = grounds(finding);
  const compose = (detail: number, grounds: number) =>
    [label(finding), "", safe(clip(finding.detail, detail)), "", ...ground.slice(0, grounds)]
      .join("\n")
      .trim();
  let [low, top] = [1, finding.detail.length];
  if (compose(top, ground.length).length <= MAX_COMMENT) return compose(top, ground.length);
  while (low < top) {
    const mid = Math.ceil((low + top) / 2);
    if (compose(mid, ground.length).length <= MAX_COMMENT) low = mid;
    else top = mid - 1;
  }
  let kept = ground.length;
  while (kept > 0 && compose(low, kept).length > MAX_COMMENT) kept--;
  return compose(low, kept);
}

interface Placed {
  finding: ReviewFinding;
  inline: boolean;
  why?: string;
}

interface Kept {
  findings: number;
  details: boolean;
}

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
      for (const ground of grounds(finding)) lines.push(`  ${ground}`);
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

function specLine(report: StoredReviewReport): string {
  if (report.coverage.spec === "unavailable") return "_No linked spec: general review._";
  if (report.coverage.spec === "not-performed") return "_Spec review not performed._";
  const result = report.assessments?.spec;
  return result
    ? `_Spec review: **${result.verdict}**. ${safeInline(result.rationale)}_`
    : "_Spec review performed._";
}

function evidenceSection(report: StoredReviewReport, details: boolean): string[] {
  const lines = ["<details><summary>Evidence and limitations</summary>", ""];
  if (report.inspection) {
    lines.push(`- Inspected ${report.inspection.files.length} files of the reviewed snapshot.`);
  }
  for (const limitation of report.limitations) lines.push(`- ${safeInline(limitation)}`);
  if (!details) {
    lines.push(
      "- Further evidence (inspection gaps, rule changes, CI evidence, requirement sources, contradictions) is only in the full report on Board (cut to GitHub's size limit).",
    );
    return [...lines, "", "</details>"];
  }
  if (report.inspection) {
    for (const gap of report.inspection.gaps) {
      lines.push(
        `- Not fully inspected: ${code(gap.path)} (${gap.reason}${gap.detail ? `: ${safeInline(gap.detail)}` : ""})`,
      );
    }
  }
  for (const change of report.ruleChanges ?? []) {
    lines.push(
      `- Rule change in ${code(change.path)} (${change.change}) assessed as **${change.assessment}**: ${safeInline(change.detail)}`,
    );
  }
  for (const evidence of report.externalEvidence ?? []) {
    lines.push(
      `- CI evidence (not run by the reviewer), ${safeInline(evidence.source)}: ${safeInline(evidence.summary)}`,
    );
  }
  for (const source of report.specification?.sources ?? []) {
    const status =
      source.status === "inaccessible"
        ? `not readable: ${source.detail ?? "no reason recorded"}`
        : `read ${source.read ?? "unknown"}${source.assessment ? `, ${source.assessment.use}: ${source.assessment.detail}` : ""}`;
    lines.push(
      `- Requirement source ${source.id} (${safeInline(source.url)}): ${safeInline(status)}`,
    );
  }
  for (const contradiction of report.contradictions ?? []) {
    lines.push(
      `- Contradiction (${contradiction.resolution}): ${safeInline(contradiction.detail)}`,
    );
  }
  return [...lines, "", "</details>"];
}

export function renderReview(
  report: StoredReviewReport,
  context: {
    marker: string;
    taskId: string;
    files: readonly PullRequestFile[];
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
      body: commentBody(finding),
    });
  }
  const full: Kept = { findings: placed.length, details: true };
  const compose = (kept: Kept) => {
    const cut = kept.findings < full.findings || !kept.details;
    return [
      `<!-- ${context.marker} -->`,
      headline(report),
      `### Merge confidence ${report.confidence.score}/5: ${MERGE_ADVICE[report.confidence.score - 1] ?? ""}`,
      ...(report.summary ? ["", safeInline(report.summary)] : []),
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

export function walkthroughMarker(repository: string, pullRequest: number): string {
  return `access-guild:pr-walkthrough repository=${repository} pr=${pullRequest}`;
}

export function renderWalkthrough({
  walkthrough: { body },
  externalEvidence: ci,
  headSha: head,
  marker,
}: Pick<WalkthroughReport, "walkthrough" | "externalEvidence"> & {
  headSha: string;
  marker: string;
}): string {
  const compose = (shownBody: string) =>
    [
      `<!-- ${marker} -->`,
      `<sub>🧭 The explainer agent's reading of the diff at \`${head.slice(0, 7)}\`, updated for each new head. Nothing was run.</sub>`,
      "",
      shownBody,
      "",
      "## Evidence",
      "",
      ...(ci.length > 0
        ? ci.map(
            (entry) =>
              `- CI (not run by the agents), ${safeInline(entry.source)}: ${safeInline(entry.summary)}`,
          )
        : ["- No CI results were available for this head."]),
    ].join("\n");
  const full = compose(safe(body));
  if (full.length <= GITHUB_COMMENT_MAX) return full;
  const lines = body.replace(/\r\n?/g, "\n").split("\n");
  const ends = blockEnds(lines);
  const cut = (end: number) => compose(`${safe(lines.slice(0, end).join("\n"))}\n\n${BODY_CUT}`);
  let [low, top] = [0, ends.length - 1];
  while (low < top) {
    const mid = Math.ceil((low + top) / 2);
    if (cut(ends[mid] ?? 0).length <= GITHUB_COMMENT_MAX) low = mid;
    else top = mid - 1;
  }
  return cut(ends[low] ?? 0);
}

function blockEnds(lines: readonly string[]): number[] {
  const ends = [0];
  for (let at = 0; at < lines.length; at++) {
    at = closingFence(lines, at) ?? at;
    ends.push(at + 1);
  }
  return ends;
}
