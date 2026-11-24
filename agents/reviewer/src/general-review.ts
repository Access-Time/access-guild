import type { ReviewRequest } from "@access-guild/contracts";
import {
  REVIEW_REPORT_SCHEMA,
  type ReviewFinding,
  type ReviewInspection,
  reviewReport,
} from "@access-guild/contracts/review-report";
import { z } from "zod";
import {
  type EveCall,
  EveConfigError,
  type EveSessions,
  EveSessionUnavailable,
  type EveTurn,
} from "./eve-session.ts";
import { RepositoryAccessUnconfigured } from "./repository-access.ts";
import {
  RepositoryAccessRefused,
  type RepositorySource,
  type repositoryWorkspace,
  SnapshotUnavailable,
} from "./repository-workspace.ts";
import {
  type ChangedFile,
  changedFiles,
  lineCount,
  type ProjectRule,
  projectRules,
  type ReviewSnapshot,
} from "./review-snapshot.ts";
import type { InspectionRecord } from "./review-tools.ts";
import {
  AttemptStopped,
  type ReviewAnalysis,
  ReviewAnalysisError,
  type ReviewAnalysisInput,
  type ReviewAnalysisResult,
  ReviewSessionUnavailable,
} from "./review-worker.ts";

/** What the model returns; coverage, inspection, evidence and the axis are decided by code. */
const modelReport = z.object({
  verdict: z.enum(["PASS", "FAIL", "INCOMPLETE"]),
  confidence: z.object({
    score: z.number().int().min(1).max(5),
    rationale: z.string().min(1).max(4000),
  }),
  explanation: z.string().min(1).max(4000),
  findings: z
    .array(
      z.object({
        severity: z.enum(["blocking", "note"]),
        title: z.string().min(1).max(200),
        detail: z.string().min(1).max(4000),
        location: z
          .object({
            path: z.string().min(1).max(500),
            line: z.number().int().positive().optional(),
            endLine: z.number().int().positive().optional(),
          })
          .optional(),
        source: z.string().min(1).max(500).optional(),
      }),
    )
    .max(100),
  ruleChanges: z
    .array(
      z.object({
        path: z.string().min(1).max(500),
        change: z.enum(["added", "modified", "deleted", "renamed"]),
        assessment: z.enum(["clarifies", "strengthens", "weakens", "unclear"]),
        detail: z.string().min(1).max(4000),
      }),
    )
    .max(50),
  limitations: z.array(z.string().min(1).max(1000)).max(30),
});

type ModelReport = z.infer<typeof modelReport>;

/** The structured result each review turn must return (Eve validates it before the turn ends). */
export const REVIEW_OUTPUT_SCHEMA = z.toJSONSchema(modelReport) as Record<string, unknown>;

const STATIC_LIMIT =
  "Static inspection only: the reviewer read the code and did not install dependencies, build, run tests or scripts, or start the application.";

/** Model limitations restating what the reviewer always states itself. */
const STANDARD_LIMIT = /^(static inspection|no specification|ci (evidence|results))/i;

export interface GeneralReviewOptions {
  sessions: EveSessions;
  workspace: ReturnType<typeof repositoryWorkspace>;
  /** Repository access for one attempt: the bridge's scoped capability in production. */
  sourceFor(input: ReviewAnalysisInput): RepositorySource;
}

/**
 * The general review behind the analysis seam: prepares the attempt's pinned snapshot, runs one
 * fresh Eve session over it with only the read-only review tools, and turns the model's answer
 * into a report whose coverage, inspection and evidence come from code. What the session's tools
 * actually returned decides what counts as inspected; a finding must point at a file it read and a
 * line that exists, every governing rule the PR edits needs an explicit assessment, a PASS with
 * required material unread becomes INCOMPLETE, and only existing CI results are evidence the
 * reviewer did not produce. Linked requirements are disclosed, not reviewed: Spec review arrives
 * separately, so this review never claims spec compliance.
 */
export function generalReviewAnalysis(options: GeneralReviewOptions): ReviewAnalysis {
  const { sessions, workspace } = options;

  return async (input) => {
    const { request, attemptId, signal, recordSession, resume } = input;
    let snapshot: ReviewSnapshot;
    try {
      snapshot = await workspace.prepare({
        attemptId,
        request,
        source: options.sourceFor(input),
        signal,
      });
    } catch (error) {
      if (error instanceof SnapshotUnavailable) return unreviewable(request, error.message);
      if (
        error instanceof RepositoryAccessRefused ||
        error instanceof RepositoryAccessUnconfigured
      ) {
        throw new ReviewAnalysisError("config", `Repository access: ${error.message}`);
      }
      throw error;
    }
    const changed = await changedFiles(snapshot);
    const rules = await projectRules(snapshot, changed);

    const cancelWhenObsolete = (sessionId: string) => {
      const obsolete = () => {
        if (signal.reason instanceof AttemptStopped && signal.reason.why !== "stopping") {
          sessions.cancel(sessionId).catch(() => {});
        }
      };
      if (signal.aborted) obsolete();
      else signal.addEventListener("abort", obsolete, { once: true });
    };
    const resumed = resume?.sessions.at(-1);
    const settle = async (turn: Promise<EveTurn>): Promise<EveTurn> => {
      const settled = await turn.catch((error: unknown) => {
        if (error instanceof EveConfigError) throw new ReviewAnalysisError("config", error.message);
        if (error instanceof EveSessionUnavailable)
          throw new ReviewSessionUnavailable(error.message);
        throw error;
      });
      if (settled.outcome === "completed") return settled;
      const ended = `Eve session ${settled.sessionId} ${settled.outcome ?? "ended unsettled"}`;
      if (settled.failure?.category === "auth") {
        throw new ReviewAnalysisError(
          "auth",
          `${ended} (${settled.failure.code}): the model provider refused the proxy's login; run \`pnpm factory login codex\``,
        );
      }
      const failure = settled.failure ? `${ended} (${settled.failure.code})` : ended;
      throw resumed ? new ReviewSessionUnavailable(failure) : new Error(failure);
    };

    let turn: EveTurn;
    if (resumed) {
      cancelWhenObsolete(resumed);
      turn = await settle(sessions.resume(resumed, signal));
    } else {
      turn = await settle(
        sessions.start(
          reviewBrief(request, snapshot, attemptId, changed, rules),
          attemptId,
          signal,
          (sessionId) => {
            recordSession(sessionId);
            cancelWhenObsolete(sessionId);
          },
          { outputSchema: REVIEW_OUTPUT_SCHEMA },
        ),
      );
    }
    const sessionId = turn.sessionId;
    const calls = [...turn.calls];
    let answer = await assess(turn, calls);
    if (answer.issues.length > 0) {
      const corrected = await settle(
        sessions.send(sessionId, correction(answer.issues), 1, signal, {
          outputSchema: REVIEW_OUTPUT_SCHEMA,
        }),
      );
      calls.push(...corrected.calls);
      answer = await assess(corrected, calls);
    }
    if (answer.issues.length > 0 || !answer.result) {
      throw new Error(
        `Review report rejected after one correction: ${answer.issues.slice(0, 5).join("; ")}`,
      );
    }
    return answer.result;

    async function assess(
      latest: EveTurn,
      allCalls: EveCall[],
    ): Promise<{ issues: string[]; result: ReviewAnalysisResult | null }> {
      const parsed = modelReport.safeParse(latest.result ?? jsonIn(latest.reply));
      if (!parsed.success) {
        return {
          issues: [
            `the report did not match the required structure (${parsed.error.issues
              .slice(0, 3)
              .map((issue) => `${issue.path.join(".") || "report"}: ${issue.message}`)
              .join("; ")})`,
          ],
          result: null,
        };
      }
      const model = parsed.data;
      const inspection = inspectionOf(allCalls, changed, rules);
      const issues = [
        ...(await locationIssues(snapshot, model, inspection, changed)),
        ...ruleChangeIssues(model, rules),
      ];
      const result = synthesize(request, snapshot, model, inspection, sessionId);
      const checked = reviewReport.safeParse({
        schema: REVIEW_REPORT_SCHEMA,
        binding: bindingOf(input),
        ...result,
      });
      if (!checked.success) {
        issues.push(...checked.error.issues.slice(0, 5).map((issue) => issue.message));
      }
      return { issues, result: issues.length === 0 ? result : null };
    }
  };
}

const bindingOf = ({ request, taskId, attemptId }: ReviewAnalysisInput) => ({
  taskId,
  attemptId,
  requestId: request.requestId,
  repository: { id: request.repository.id, fullName: request.repository.fullName },
  pullRequest: {
    number: request.pullRequest.number,
    headSha: request.pullRequest.head.sha,
    baseSha: request.pullRequest.base.sha,
  },
});

/** A JSON object in a reply, for a turn that answered in text instead of a structured result. */
function jsonIn(reply: string): unknown {
  const fenced = reply.match(/```(?:json)?\s*\n([\s\S]*?)\n```/)?.[1];
  const text = fenced ?? reply.slice(reply.indexOf("{"), reply.lastIndexOf("}") + 1);
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function specCoverage(request: ReviewRequest): {
  spec: "unavailable" | "not-performed";
  limitation: string;
} {
  const count = request.requirements.length;
  return count === 0
    ? {
        spec: "unavailable",
        limitation:
          "No specification is linked to this PR: this is a general review against the repository's own rules and engineering correctness, not a spec review.",
      }
    : {
        spec: "not-performed",
        limitation: `The PR links ${count} requirement source${count === 1 ? "" : "s"}; this reviewer release does not retrieve them, so no spec compliance is claimed.`,
      };
}

/** Merged coverage of [from, to) ranges reaching `total`. */
function covers(ranges: [number, number][], start: number, total: number): boolean {
  let reached = start;
  for (const [from, to] of [...ranges].sort((a, b) => a[0] - b[0])) {
    if (from > reached) return false;
    reached = Math.max(reached, to);
    if (reached >= total) return true;
  }
  return reached >= total;
}

/**
 * What the session read, from its tools' own records: files whose content or diff it received,
 * and required material it did not read in full. Changed material files need their whole diff, or
 * their whole head version (base version when deleted); required project rules need their whole
 * target-branch version; code that cannot be read at all is a gap whatever was tried.
 */
function inspectionOf(
  calls: EveCall[],
  changed: ChangedFile[],
  rules: ProjectRule[],
): ReviewInspection {
  const records: InspectionRecord[] = calls
    .filter((call) => call.outcome === "completed")
    .map((call) => (call.output as { inspection?: InspectionRecord } | undefined)?.inspection)
    .filter((record): record is InspectionRecord =>
      Boolean(record && typeof record.path === "string"),
    );
  const read = (path: string, scope: InspectionRecord["scope"]) => {
    const own = records.filter((record) => record.path === path && record.scope === scope);
    if (own.length === 0) return "none" as const;
    const total = own[0]?.total ?? 0;
    const complete =
      scope === "diff"
        ? covers(
            own.map((r) => [r.from, r.to]),
            0,
            total,
          )
        : total === 0 ||
          covers(
            own.map((r) => [r.from, r.to + 1]),
            1,
            total + 1,
          );
    return complete ? ("complete" as const) : ("partial" as const);
  };
  const gaps: ReviewInspection["gaps"] = [];
  for (const file of changed) {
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
      read(file.path, "diff"),
      read(file.path, file.status === "deleted" ? "base" : "head"),
    ];
    if (views.includes("complete")) continue;
    gaps.push({
      path: file.path,
      reason: views.includes("partial") ? "truncated" : "not-inspected",
    });
  }
  for (const rule of rules) {
    if (!rule.required) continue;
    const views = [read(rule.path, "base"), ...(rule.changedByPr ? [] : [read(rule.path, "head")])];
    if (views.includes("complete")) continue;
    gaps.push({
      path: rule.path,
      reason: views.includes("partial") ? "truncated" : "not-inspected",
    });
  }
  return { files: [...new Set(records.map((record) => record.path))].sort(), gaps };
}

async function locationIssues(
  snapshot: ReviewSnapshot,
  model: ModelReport,
  inspection: ReviewInspection,
  changed: ChangedFile[],
): Promise<string[]> {
  const issues: string[] = [];
  const inspected = new Set(inspection.files);
  for (const { location, title } of model.findings) {
    if (!location) continue;
    const where = `finding "${title.slice(0, 80)}" at ${location.path}`;
    if (!inspected.has(location.path)) {
      issues.push(`${where}: that file was never read through the review tools in this session`);
      continue;
    }
    const deleted = changed.some(
      (file) => file.path === location.path && file.status === "deleted",
    );
    const lines = await lineCount(snapshot, deleted ? "base" : "head", location.path);
    if (lines === null) {
      issues.push(`${where}: no such file at the ${deleted ? "base" : "head"} commit`);
      continue;
    }
    for (const line of [location.line, location.endLine]) {
      if (line !== undefined && line > lines)
        issues.push(`${where}: line ${line} is past its ${lines} lines`);
    }
  }
  return issues;
}

function ruleChangeIssues(model: ModelReport, rules: ProjectRule[]): string[] {
  const assessed = new Set(model.ruleChanges.map((change) => change.path));
  return rules
    .filter((rule) => rule.changedByPr !== null && !assessed.has(rule.path))
    .map(
      (rule) =>
        `the PR changes governing rule ${rule.path} (${rule.changedByPr}) but it is not assessed in ruleChanges`,
    );
}

function synthesize(
  request: ReviewRequest,
  snapshot: ReviewSnapshot,
  model: ModelReport,
  inspection: ReviewInspection,
  sessionId: string,
): ReviewAnalysisResult {
  const { spec, limitation } = specCoverage(request);
  const limitations = [STATIC_LIMIT, limitation];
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
  let verdict = model.verdict;
  if (verdict === "PASS" && inspection.gaps.length > 0) {
    verdict = "INCOMPLETE";
    limitations.push(
      `Verdict lowered from PASS to INCOMPLETE: required material was not fully inspected (${inspection.gaps.map((gap) => gap.path).join(", ")}).`,
    );
  }
  // The standard statements above are the reviewer's own; the model's versions would repeat them.
  limitations.push(...model.limitations.filter((limit) => !STANDARD_LIMIT.test(limit.trim())));
  const findings: ReviewFinding[] = model.findings.map((finding) => ({
    axis: "standards",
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
    ...(finding.source ? { source: finding.source } : {}),
  }));
  return {
    verdict,
    confidence: model.confidence,
    explanation: model.explanation,
    coverage: { standards: "performed", spec },
    findings,
    limitations: limitations.slice(0, 50).map((text) => text.slice(0, 1000)),
    sessions: [sessionId],
    inspection: { files: inspection.files.slice(0, 2000), gaps: inspection.gaps.slice(0, 500) },
    ruleChanges: model.ruleChanges,
    externalEvidence: snapshot.ci
      ? [{ kind: "ci", source: snapshot.ci.source, summary: snapshot.ci.summary }]
      : [],
  };
}

/** A review that could not start: the pinned snapshot is unavailable, so nothing was inspected. */
function unreviewable(request: ReviewRequest, reason: string): ReviewAnalysisResult {
  return {
    verdict: "INCOMPLETE",
    confidence: {
      score: 1,
      rationale: "No code was inspected, so there is no basis for confidence in the change.",
    },
    explanation: `The pinned snapshot of ${request.repository.fullName}#${request.pullRequest.number} could not be obtained, so the change was not reviewed.`,
    coverage: { standards: "not-performed", spec: specCoverage(request).spec },
    findings: [],
    limitations: [reason.slice(0, 1000)],
    sessions: [],
  };
}

function correction(issues: string[]): string {
  return [
    "Your report cannot be accepted yet:",
    ...issues.slice(0, 20).map((issue) => `- ${issue}`),
    "",
    "Read anything you still need with the review tools, fix these points, and return the complete report again. Point findings only at files you read and lines that exist; assess every governing rule the PR changes in ruleChanges.",
  ].join("\n");
}

const describeFile = (file: ChangedFile) =>
  `- ${file.path} (${file.status}${file.oldPath ? ` from ${file.oldPath}` : ""}; ${file.readability}${file.reason ? `: ${file.reason}` : ""})`;

const describeRule = (rule: ProjectRule) =>
  `- ${rule.path} (${rule.kind}${rule.required ? ", required reading" : ""}${rule.at === "head" ? ", added by this PR" : ""}${rule.changedByPr ? `, changed by this PR: ${rule.changedByPr}` : ""}${rule.status ? `, status ${rule.status}` : ""})`;

/** The attempt's opening message: the snapshot, what changed and what governs it. Trusted data only. */
function reviewBrief(
  request: ReviewRequest,
  snapshot: ReviewSnapshot,
  attemptId: string,
  changed: ChangedFile[],
  rules: ProjectRule[],
): string {
  const { pullRequest, repository } = request;
  const { limitation } = specCoverage(request);
  return [
    `Review attempt ${attemptId}: ${repository.fullName} pull request #${pullRequest.number}.`,
    `Head commit ${snapshot.headSha}; target branch ${snapshot.baseRef} at ${snapshot.baseSha}; merge base ${snapshot.mergeBase}.`,
    "",
    `Changed files (${changed.length}):`,
    ...changed.slice(0, 300).map(describeFile),
    ...(changed.length > 300
      ? [`- ... and ${changed.length - 300} more (list_changed_files has them all)`]
      : []),
    "",
    rules.length > 0
      ? `Governing project rules (target branch is the baseline):\n${rules.map(describeRule).join("\n")}`
      : "The repository has no agent guide, coding standards, glossary or ADRs: review against engineering correctness and say so.",
    "",
    snapshot.ci
      ? `Existing CI results are available as external evidence (read_ci_evidence): ${snapshot.ci.summary}.`
      : `Existing CI results are not available: ${snapshot.ciUnavailable ?? "none could be read"}.`,
    limitation,
    "",
    "Read every material changed file's diff in full (page with nextOffset until it is null), read every required rule in full at the base, consult accepted ADRs and surrounding code where relevant, then return the report.",
  ].join("\n");
}
