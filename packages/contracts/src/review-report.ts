import { z } from "zod";

/**
 * The review report a reviewer accepts on a review task: platform-neutral, bound to the task,
 * review attempt and PR snapshot it reviewed. The reviewer stores it on the task as an attachment
 * beside a readable summary, then completes the task with a {@link ReviewResult} naming it. The
 * GitHub bridge publishes only a report a completed task names. Fields are only ever added in a
 * compatible way; an incompatible change is a new schema version. No credentials, ever.
 */
export const REVIEW_REPORT_SCHEMA = "access-guild.review-report/v1";

const MAX_TEXT = 4000;
const commitSha = z.string().regex(/^[0-9a-f]{40}$|^[0-9a-f]{64}$/, "full commit SHA");
const positiveId = z.number().int().positive();
const text = (max = MAX_TEXT) => z.string().trim().min(1).max(max);

export const reviewFinding = z
  .object({
    /** Standards: project rules and engineering correctness. Spec: linked requirements. */
    axis: z.enum(["standards", "spec"]),
    /** Blocking findings decide a FAIL; notes are judgment calls. */
    severity: z.enum(["blocking", "note"]),
    title: text(200),
    detail: text(),
    /** Where in the reviewed snapshot; absent for findings without a source line. */
    location: z
      .object({
        path: text(500),
        line: z.number().int().positive().optional(),
        endLine: z.number().int().positive().optional(),
      })
      .strict()
      .optional(),
    /** The project rule or requirement the finding rests on. */
    source: text(500).optional(),
  })
  .strict();

const snapshotPath = text(500);

/**
 * What the review actually read of the snapshot, recorded by the reviewer's own tooling rather
 * than claimed by the model. Required material it could not read in full is a gap.
 */
export const reviewInspection = z
  .object({
    /** Snapshot files whose content or diff the review received. */
    files: z.array(snapshotPath).max(2000),
    /** Required material (changed code, governing project rules) left unread or read in part. */
    gaps: z
      .array(
        z
          .object({
            path: snapshotPath,
            reason: z.enum(["unreadable", "truncated", "not-inspected"]),
            detail: text(500).optional(),
          })
          .strict(),
      )
      .max(500),
  })
  .strict();

/**
 * A PR's change to a governing project rule (standards, agent guide, glossary, ADR). The review
 * applies the target branch's rules and assesses the proposed change explicitly, so a PR cannot
 * silently relax the criteria it is reviewed against.
 */
export const ruleChange = z
  .object({
    path: snapshotPath,
    change: z.enum(["added", "modified", "deleted", "renamed"]),
    assessment: z.enum(["clarifies", "strengthens", "weakens", "unclear"]),
    detail: text(),
  })
  .strict();

/**
 * Evidence the reviewer read but did not produce, attributed to its source. Only existing CI
 * results: the reviewer runs no project checks, so it cannot report any it ran.
 */
export const externalEvidence = z
  .object({ kind: z.literal("ci"), source: text(500), summary: text() })
  .strict();

export const reviewReport = z
  .object({
    schema: z.literal(REVIEW_REPORT_SCHEMA),
    binding: z
      .object({
        /** The Board review task the report answers. */
        taskId: text(100),
        /** The review attempt that produced it, under one claim of the task. */
        attemptId: text(128),
        /** The review request's id (the task's idempotency key). */
        requestId: text(200),
        repository: z.object({ id: positiveId, fullName: text(200) }).strict(),
        pullRequest: z
          .object({ number: positiveId, headSha: commitSha, baseSha: commitSha })
          .strict(),
      })
      .strict(),
    /**
     * PASS: no blocking issue within the reported coverage. FAIL: blocking findings. INCOMPLETE:
     * required inspection could not be performed. The verdict is about the code, not the task.
     */
    verdict: z.enum(["PASS", "FAIL", "INCOMPLETE"]),
    /** Confidence that the reviewed changes are correct, 1 to 5, separate from the verdict. */
    confidence: z.object({ score: z.number().int().min(1).max(5), rationale: text() }).strict(),
    /** What changed, how and why, distinguishing stated intent from reviewer inference. */
    explanation: text(),
    coverage: z
      .object({
        standards: z.enum(["performed", "not-performed"]),
        /** `unavailable`: the PR identifies no accessible specification (general review). */
        spec: z.enum(["performed", "unavailable", "not-performed"]),
      })
      .strict(),
    findings: z.array(reviewFinding).max(200),
    /** Coverage and evidence limits, such as static inspection only. */
    limitations: z.array(text(1000)).max(50),
    /** Eve sessions of the attempt, for tracing; local evidence, not authority. */
    sessions: z.array(text(128)).max(20),
    /** Present on every performed review; absent only on reports that inspected no code. */
    inspection: reviewInspection.optional(),
    ruleChanges: z.array(ruleChange).max(100).optional(),
    externalEvidence: z.array(externalEvidence).max(20).optional(),
  })
  .strict()
  .superRefine((report, ctx) => {
    const blocking = report.findings.some((finding) => finding.severity === "blocking");
    const issue = (message: string) => ctx.addIssue({ code: "custom", message });
    if (report.verdict === "FAIL" && !blocking) issue("a FAIL verdict needs a blocking finding");
    if (report.verdict === "PASS" && blocking)
      issue("a PASS verdict cannot keep blocking findings");
    if (report.verdict === "PASS" && report.coverage.standards !== "performed") {
      issue("a PASS verdict needs a performed standards review");
    }
    if (report.verdict === "INCOMPLETE" && report.limitations.length === 0) {
      issue("an INCOMPLETE verdict must state what could not be inspected");
    }
    if (report.coverage.standards === "performed" && !report.inspection) {
      issue("a performed standards review must record its inspection");
    }
    if (report.verdict === "PASS" && (report.inspection?.gaps.length ?? 0) > 0) {
      issue("a PASS verdict cannot leave required material unread (inspection gaps)");
    }
    const inspected = new Set(report.inspection?.files ?? []);
    for (const { location } of report.findings) {
      if (!location) continue;
      if (!inspected.has(location.path)) {
        issue(`finding location ${location.path} is not a file the review inspected`);
      }
      if (location.endLine !== undefined && location.endLine < (location.line ?? 1)) {
        issue(`finding location ${location.path}: endLine before line`);
      }
    }
    for (const axis of ["standards", "spec"] as const) {
      if (
        report.coverage[axis] !== "performed" &&
        report.findings.some((finding) => finding.axis === axis)
      ) {
        issue(`${axis} findings need a performed ${axis} review`);
      }
    }
  });

export type ReviewReport = z.infer<typeof reviewReport>;
export type ReviewFinding = z.infer<typeof reviewFinding>;
export type ReviewInspection = z.infer<typeof reviewInspection>;
export type RuleChange = z.infer<typeof ruleChange>;

/** Validates a report at the exchange; throws with the contract's reasons. */
export function parseReviewReport(value: unknown): ReviewReport {
  return reviewReport.parse(value);
}

/**
 * The result a reviewer completes a review task with. Completion under a valid claim is what
 * accepts a report: it names the reply carrying the report, its attachment and the SHA-256 of
 * the attachment's bytes. Reports stored without such a completion are never publication
 * authority.
 */
export const REVIEW_RESULT_SCHEMA = "access-guild.review-result/v1";

export const reviewResult = z
  .object({
    schema: z.literal(REVIEW_RESULT_SCHEMA),
    attemptId: text(128),
    verdict: z.enum(["PASS", "FAIL", "INCOMPLETE"]),
    report: z
      .object({
        /** The task-thread reply whose attachment is the report. */
        message: text(100),
        attachment: text(200),
        sha256: z.string().regex(/^[0-9a-f]{64}$/),
      })
      .strict(),
  })
  .strict();

export type ReviewResult = z.infer<typeof reviewResult>;

/** The task's completion result: compact JSON, well inside Board's result limit. */
export function formatReviewResult(result: ReviewResult): string {
  return JSON.stringify(reviewResult.parse(result));
}

/** Reads a completed review task's result; throws when it names no accepted report. */
export function parseReviewResult(result: string): ReviewResult {
  return reviewResult.parse(JSON.parse(result));
}
