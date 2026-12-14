import { z } from "zod";
import { externalEvidence, reportBinding } from "./report-binding.ts";

export const REVIEW_REPORT_SCHEMA = "access-guild.review-report/v2";
export const REVIEW_REPORT_SCHEMA_V1 = "access-guild.review-report/v1";

const MAX_TEXT = 4000;
const text = (max = MAX_TEXT) => z.string().trim().min(1).max(max);

const requirementSourceId = z.string().regex(/^R([1-9]|10)$/, "requirement source id R1-R10");

export const requirementCitation = z
  .object({ source: requirementSourceId, quote: text(500) })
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

export const requirementSource = z
  .object({
    id: requirementSourceId,
    kind: z.enum(["issue", "link"]),
    url: text(500),
    status: z.enum(["retrieved", "inaccessible"]),
    detail: text(1000).optional(),
    version: z
      .object({
        retrievedAt: z.iso.datetime(),
        sha256: z.string().regex(/^[0-9a-f]{64}$/),
        bytes: z.number().int().nonnegative(),
        truncated: z.boolean(),
        revision: text(300).optional(),
        title: text(300).optional(),
        resolvedUrl: text(500).optional(),
      })
      .strict()
      .optional(),
    read: z.enum(["complete", "partial", "none"]).optional(),
    assessment: z
      .object({
        use: z.enum(["applied", "context-only", "not-requirements", "ambiguous", "conflicting"]),
        detail: text(),
      })
      .strict()
      .optional(),
  })
  .strict();

export const reviewSpecification = z
  .object({
    scope: text().optional(),
    description: z
      .object({
        status: z.enum(["retrieved", "unavailable"]),
        version: z
          .object({
            updatedAt: text(100).optional(),
            sha256: z.string().regex(/^[0-9a-f]{64}$/),
          })
          .strict()
          .optional(),
        detail: text(1000).optional(),
      })
      .strict()
      .optional(),
    sources: z.array(requirementSource).max(10),
  })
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
    schema: z.enum([REVIEW_REPORT_SCHEMA, REVIEW_REPORT_SCHEMA_V1]),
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

export const reviewReport = reviewReportFields
  .extend({ schema: z.literal(REVIEW_REPORT_SCHEMA) })
  .superRefine(reportRules);

export const storedReviewReport = reviewReportFields.superRefine((report, ctx) => {
  reportRules(report, ctx);
  const followUps = followUpIds(report).length > 0 || report.resolved || report.withdrawn;
  if (report.schema === REVIEW_REPORT_SCHEMA_V1 && followUps) {
    ctx.addIssue({ code: "custom", message: "a v1 review report has no follow-ups" });
  }
});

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

  const sources = report.specification?.sources ?? [];
  const ids = new Set<string>();
  for (const source of sources) {
    if (ids.has(source.id)) issue(`requirement source ${source.id} is listed twice`);
    ids.add(source.id);
    if (source.status === "retrieved" && !source.version) {
      issue(`retrieved requirement source ${source.id} must record its version`);
    }
    if (source.status === "inaccessible" && !source.detail) {
      issue(`inaccessible requirement source ${source.id} must say why`);
    }
    if (source.status === "inaccessible" && (source.version || source.assessment)) {
      issue(`inaccessible requirement source ${source.id} cannot have been read or assessed`);
    }
  }
  const applied = sources.filter(
    (source) => source.status === "retrieved" && source.assessment?.use === "applied",
  );
  if (report.coverage.spec === "performed") {
    if (!report.specification) issue("a performed spec review must record its specification");
    else if (applied.length === 0) {
      issue("a performed spec review needs an applied, retrieved requirement source");
    }
    if (report.specification && !report.specification.scope) {
      issue("a performed spec review must state its scope");
    }
  }
  if (report.coverage.spec !== "performed" && applied.length > 0) {
    issue("applied requirement sources need a performed spec review");
  }
  if (report.verdict === "PASS") {
    for (const source of applied) {
      if (source.version?.truncated || source.read !== "complete") {
        issue(`a PASS verdict cannot rest on requirement source ${source.id} read only in part`);
      }
    }
  }
  const citable = new Set(
    sources
      .filter(
        (source) =>
          source.status === "retrieved" &&
          (source.assessment?.use === "applied" || source.assessment?.use === "context-only"),
      )
      .map((source) => source.id),
  );
  for (const finding of report.findings) {
    const citations = [
      ...(finding.axis === "spec" ? [finding.requirement] : []),
      ...(finding.merged ?? [])
        .filter((entry) => entry.axis === "spec")
        .map((entry) => entry.requirement),
    ];
    for (const citation of citations) {
      if (!citation) {
        issue(`spec finding "${finding.title.slice(0, 80)}" must cite its requirement`);
      } else if (!citable.has(citation.source)) {
        issue(
          `spec finding "${finding.title.slice(0, 80)}" cites ${citation.source}, not an applied requirement source`,
        );
      }
    }
  }
  const followedUp = new Set<string>();
  for (const earlier of followUpIds(report)) {
    if (followedUp.has(earlier)) issue(`earlier finding ${earlier} has more than one follow-up`);
    followedUp.add(earlier);
  }
}

export type ReviewReport = z.infer<typeof reviewReport>;
export type StoredReviewReport = z.infer<typeof storedReviewReport>;
export type ReviewFinding = z.infer<typeof reviewFinding>;
export type ReviewInspection = z.infer<typeof reviewInspection>;
export type RuleChange = z.infer<typeof ruleChange>;
export type RequirementSource = z.infer<typeof requirementSource>;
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

export const previousReviewReport = storedReviewReport.transform((report) => ({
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

export function parseStoredReviewReport(value: unknown): StoredReviewReport {
  return storedReviewReport.parse(value);
}

export function readPreviousReview(value: unknown): PreviousReviewReport {
  return previousReviewReport.parse(value);
}
