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

/** A requirement source's id in the report's specification: `R1` to `R10`, as the request lists them. */
const requirementSourceId = z.string().regex(/^R([1-9]|10)$/, "requirement source id R1-R10");

/** The requirement a Spec finding rests on: its source and the requirement's own words there. */
export const requirementCitation = z
  .object({ source: requirementSourceId, quote: text(500) })
  .strict();

const axis = z.enum(["standards", "spec"]);
const severity = z.enum(["blocking", "note"]);

export const reviewFinding = z
  .object({
    /** Standards: project rules and engineering correctness. Spec: linked requirements. */
    axis,
    /** Blocking findings decide a FAIL; notes are judgment calls. */
    severity,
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
    /** Spec findings: the requirement source and quoted requirement the finding rests on. */
    requirement: requirementCitation.optional(),
    /**
     * Equivalent findings the other pass (or the same one) made, merged into this one by
     * synthesis: each keeps its own axis and citation, so deduplication loses neither.
     */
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

/**
 * One requirement source the review request referenced, as the reviewer's trusted code retrieved
 * it: the version of the content the Spec pass read, or why it could not be read. Never fetched
 * by the model, never guessed when inaccessible.
 */
export const requirementSource = z
  .object({
    id: requirementSourceId,
    kind: z.enum(["issue", "link"]),
    url: text(500),
    status: z.enum(["retrieved", "inaccessible"]),
    /** Why an inaccessible source could not be read. */
    detail: text(1000).optional(),
    version: z
      .object({
        retrievedAt: z.iso.datetime(),
        /** SHA-256 of the exact text the review read. */
        sha256: z.string().regex(/^[0-9a-f]{64}$/),
        bytes: z.number().int().nonnegative(),
        /** True when the source was longer than the reviewer reads: only its start was available. */
        truncated: z.boolean(),
        /** The source's own version marker: issue update time, file blob at a ref, ETag. */
        revision: text(300).optional(),
        title: text(300).optional(),
        /** Where the content came from after redirects, when not the referenced URL. */
        resolvedUrl: text(500).optional(),
      })
      .strict()
      .optional(),
    /** How much of the retrieved text the Spec pass read, from its own tool records. */
    read: z.enum(["complete", "partial", "none"]).optional(),
    /**
     * The Spec pass's judgement of the source: `applied` states requirements in this PR's scope;
     * `context-only` informs scope without in-scope requirements; `not-requirements`, `ambiguous`
     * and `conflicting` are disclosed rather than reviewed against.
     */
    assessment: z
      .object({
        use: z.enum(["applied", "context-only", "not-requirements", "ambiguous", "conflicting"]),
        detail: text(),
      })
      .strict()
      .optional(),
  })
  .strict();

/** What the Spec review was based on: its scope and every requirement source, read or not. */
export const reviewSpecification = z
  .object({
    /** The requirements the PR affects and claims to finish, which bound the Spec assessment. */
    scope: text().optional(),
    /** The PR's description at review time: author-stated intent, read as data. */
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

/** Disagreeing findings or evidence the synthesis found, and whether it resolved them. */
export const reviewContradiction = z
  .object({
    findings: z.array(text(200)).max(10),
    detail: text(),
    resolution: z.enum(["resolved", "unresolved"]),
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

/** Markdown whose ``` code fences all close, so it cannot swallow what follows it on GitHub. */
const markdown = (max: number) =>
  text(max).refine((value) => (value.match(/^\s*```/gm)?.length ?? 0) % 2 === 0, {
    message: "every code fence must be closed",
  });

/**
 * The explainer's walkthrough of the change for people: written by its own pass, which sees the
 * diff but not the review's findings, and published as its own PR comment. Markdown; `works` may
 * hold Mermaid diagrams. It describes the reviewer's reading of the diff: nothing was run.
 */
export const reviewWalkthrough = z
  .object({
    /** The previous behavior or structure, the resulting one, and the problem solved. */
    changed: markdown(MAX_TEXT),
    /** The important path step by step, with the smallest visual that explains it. */
    works: markdown(8000),
    /** Concrete compatibility, rollback or remaining-work concerns, when there are any. */
    risks: markdown(MAX_TEXT).optional(),
  })
  .strict();

export type ReviewWalkthrough = z.infer<typeof reviewWalkthrough>;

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
    /** The review's result in one to three sentences, for people: what it found, not what it did. */
    summary: text(600).optional(),
    /** The explainer's walkthrough; absent when the explainer pass did not finish. */
    walkthrough: reviewWalkthrough.optional(),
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
    /** Each pass's own result, so a Standards PASS and a Spec FAIL stay distinct. */
    assessments: z
      .object({ standards: axisResult.optional(), spec: axisResult.optional() })
      .strict()
      .optional(),
    specification: reviewSpecification.optional(),
    contradictions: z.array(reviewContradiction).max(20).optional(),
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
  });

export type ReviewReport = z.infer<typeof reviewReport>;
export type ReviewFinding = z.infer<typeof reviewFinding>;
export type ReviewInspection = z.infer<typeof reviewInspection>;
export type RuleChange = z.infer<typeof ruleChange>;
export type RequirementSource = z.infer<typeof requirementSource>;
export type ReviewSpecification = z.infer<typeof reviewSpecification>;
export type ReviewContradiction = z.infer<typeof reviewContradiction>;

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
