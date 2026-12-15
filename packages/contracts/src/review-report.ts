import { z } from "zod";
import { externalEvidence, reportBinding } from "./report-binding.ts";

export const REVIEW_REPORT_SCHEMA = "access-guild.review-report/v1";

const MAX_TEXT = 4000;
const text = (max = MAX_TEXT) => z.string().trim().min(1).max(max);

export const SPEC_ID = "SPEC";

export const requirementCitation = z
  .object({ source: z.literal(SPEC_ID), quote: text(500) })
  .strict();

const axis = z.enum(["standards", "spec"]);
const severity = z.enum(["blocking", "note"]);

export const earlierFindingId = z.string().regex(/^E[1-9][0-9]*$/, "earlier finding id E1-En");

const findingLocation = z
  .object({
    path: text(500),
    line: z.number().int().positive().optional(),
    endLine: z.number().int().positive().optional(),
  })
  .strict();

export const closedFollowUp = z
  .object({
    earlier: earlierFindingId,
    reason: text(500).regex(/^[^\r\n]*$/, "a one-line reason"),
  })
  .strict();

export const reviewFinding = z
  .object({
    axis,
    severity,
    title: text(200),
    detail: text(),
    location: findingLocation.optional(),
    earlier: earlierFindingId.optional(),
    source: text(500).optional(),
    requirement: requirementCitation.optional(),
    merged: z
      .array(
        z
          .object({
            axis,
            severity,
            title: text(200),
            source: text(500).optional(),
            requirement: requirementCitation.optional(),
          })
          .strict(),
      )
      .max(10)
      .optional(),
  })
  .strict();

export const reviewSpec = z.discriminatedUnion("status", [
  z
    .object({
      status: z.literal("present"),
      sha256: z.string().regex(/^[0-9a-f]{64}$/),
      bytes: z.number().int().nonnegative(),
      read: z.enum(["complete", "partial", "none"]),
    })
    .strict(),
  z.object({ status: z.literal("absent"), confirmedBy: text(100) }).strict(),
]);

export const reviewSpecification = z
  .object({ scope: text().optional(), spec: reviewSpec })
  .strict();

const axisResult = z
  .object({ verdict: z.enum(["PASS", "FAIL", "INCOMPLETE"]), rationale: text() })
  .strict();

export const reviewContradiction = z
  .object({
    findings: z.array(text(200)).max(10),
    detail: text(),
    resolution: z.enum(["resolved", "unresolved"]),
  })
  .strict();

const snapshotPath = text(500);

export const reviewInspection = z
  .object({
    files: z.array(snapshotPath).max(2000),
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

export const ruleChange = z
  .object({
    path: snapshotPath,
    change: z.enum(["added", "modified", "deleted", "renamed"]),
    assessment: z.enum(["clarifies", "strengthens", "weakens", "unclear"]),
    detail: text(),
  })
  .strict();

const reviewReportFields = z
  .object({
    schema: z.literal(REVIEW_REPORT_SCHEMA),
    binding: reportBinding,
    verdict: z.enum(["PASS", "FAIL", "INCOMPLETE"]),
    confidence: z.object({ score: z.number().int().min(1).max(5), rationale: text() }).strict(),
    explanation: text(),
    summary: text(600).optional(),
    coverage: z
      .object({
        standards: z.enum(["performed", "not-performed"]),
        spec: z.enum(["performed", "unavailable", "not-performed"]),
      })
      .strict(),
    findings: z.array(reviewFinding).max(200),
    limitations: z.array(text(1000)).max(50),
    sessions: z.array(text(128)).max(20),
    inspection: reviewInspection.optional(),
    ruleChanges: z.array(ruleChange).max(100).optional(),
    externalEvidence: z.array(externalEvidence).max(20).optional(),
    assessments: z
      .object({ standards: axisResult.optional(), spec: axisResult.optional() })
      .strict()
      .optional(),
    specification: reviewSpecification.optional(),
    contradictions: z.array(reviewContradiction).max(20).optional(),
    resolved: z.array(closedFollowUp).max(200).optional(),
    withdrawn: z.array(closedFollowUp).max(200).optional(),
  })
  .strict();

type ReviewReportFields = z.infer<typeof reviewReportFields>;

export const reviewReport = reviewReportFields.superRefine(reportRules);

function followUpIds(report: ReviewReportFields): string[] {
  return [
    ...report.findings.flatMap((finding) => (finding.earlier ? [finding.earlier] : [])),
    ...(report.resolved ?? []).map((entry) => entry.earlier),
    ...(report.withdrawn ?? []).map((entry) => entry.earlier),
  ];
}

function reportRules(report: ReviewReportFields, ctx: z.RefinementCtx): void {
  const blocking = report.findings.some((finding) => finding.severity === "blocking");
  const issue = (message: string) => ctx.addIssue({ code: "custom", message });
  if (report.verdict === "FAIL" && !blocking) issue("a FAIL verdict needs a blocking finding");
  if (report.verdict === "PASS" && blocking) issue("a PASS verdict cannot keep blocking findings");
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
    const result = report.assessments?.[axis];
    if (!result) continue;
    if (report.coverage[axis] !== "performed") {
      issue(`a ${axis} result needs a performed ${axis} review`);
    }
    const blockingOnAxis = report.findings.some(
      (finding) =>
        (finding.axis === axis && finding.severity === "blocking") ||
        finding.merged?.some((entry) => entry.axis === axis && entry.severity === "blocking"),
    );
    if (result.verdict === "FAIL" && !blockingOnAxis) {
      issue(`a ${axis} FAIL result needs a blocking ${axis} finding`);
    }
    if (result.verdict !== "FAIL" && blockingOnAxis) {
      issue(`a ${axis} result with a blocking ${axis} finding must be FAIL`);
    }
    if (report.verdict === "PASS" && result.verdict !== "PASS") {
      issue(`a PASS verdict needs every axis to PASS (${axis} is ${result.verdict})`);
    }
  }

  const spec = report.specification?.spec;
  if (report.coverage.spec === "performed") {
    if (spec?.status !== "present") issue("a performed spec review needs a spec");
    else if (!report.specification?.scope) issue("a performed spec review must state its scope");
  }
  if (spec?.status !== "present" && report.specification?.scope) {
    issue("a spec scope needs a spec");
  }
  if (report.verdict === "PASS" && report.coverage.spec === "performed") {
    if (spec?.status === "present" && spec.read !== "complete") {
      issue("a PASS verdict cannot rest on a spec read only in part");
    }
  }
  for (const finding of report.findings) {
    const citations = [
      ...(finding.axis === "spec" ? [finding.requirement] : []),
      ...(finding.merged ?? [])
        .filter((entry) => entry.axis === "spec")
        .map((entry) => entry.requirement),
    ];
    if (citations.some((citation) => !citation)) {
      issue(`spec finding "${finding.title.slice(0, 80)}" must cite SPEC with a quote`);
    }
  }
  const followedUp = new Set<string>();
  for (const earlier of followUpIds(report)) {
    if (followedUp.has(earlier)) issue(`earlier finding ${earlier} has more than one follow-up`);
    followedUp.add(earlier);
  }
}

export type ReviewReport = z.infer<typeof reviewReport>;
export type ReviewFinding = z.infer<typeof reviewFinding>;
export type ReviewInspection = z.infer<typeof reviewInspection>;
export type RuleChange = z.infer<typeof ruleChange>;
export type ReviewSpec = z.infer<typeof reviewSpec>;
export type ReviewSpecification = z.infer<typeof reviewSpecification>;
export type ReviewContradiction = z.infer<typeof reviewContradiction>;

export const earlierFinding = z
  .object({
    id: earlierFindingId,
    axis,
    severity,
    title: text(200),
    detail: text(),
    location: findingLocation.optional(),
  })
  .strict();

export const previousReviewReport = reviewReport.transform((report) => ({
  headSha: report.binding.pullRequest.headSha,
  findings: report.findings.map(
    ({ axis, severity, title, detail, location }, index): EarlierFinding => ({
      id: `E${index + 1}`,
      axis,
      severity,
      title,
      detail,
      ...(location ? { location } : {}),
    }),
  ),
}));

export type EarlierFinding = z.infer<typeof earlierFinding>;
export type PreviousReviewReport = z.infer<typeof previousReviewReport>;

export function parseReviewReport(value: unknown): ReviewReport {
  return reviewReport.parse(value);
}

export function readPreviousReview(value: unknown): PreviousReviewReport | null {
  const read = previousReviewReport.safeParse(value);
  return read.success ? read.data : null;
}
