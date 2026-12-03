import {
  type EveCall,
  EveConfigError,
  type EveSessions,
  EveSessionUnavailable,
  type EveTurn,
} from "@access-guild/agent-runtime/eve-session";
import type { ReviewRequest } from "@access-guild/contracts";
import {
  REVIEW_REPORT_SCHEMA,
  type RequirementSource,
  type ReviewContradiction,
  type ReviewFinding,
  type ReviewInspection,
  type ReviewWalkthrough,
  reviewReport,
} from "@access-guild/contracts/review-report";
import {
  type ChangedFile,
  changedFiles,
  lineCount,
  type ProjectRule,
  projectRules,
  type RepositorySnapshot,
} from "@access-guild/repository-snapshot";
import {
  type PublicPageFetch,
  publicPageFetcher,
} from "@access-guild/repository-snapshot/public-page";
import { RepositoryAccessUnconfigured } from "@access-guild/repository-snapshot/repository-access";
import {
  type RetrievedRequirements,
  retrieveRequirements,
} from "@access-guild/repository-snapshot/requirement-sources";
import {
  RepositoryAccessRefused,
  type RepositorySource,
  type RepositoryWorkspace,
  SnapshotUnavailable,
} from "@access-guild/repository-snapshot/workspace";
import { z } from "zod";
import { attemptRecords } from "./attempt-records.ts";
import {
  EXPLAINER_OUTPUT_SCHEMA,
  explainerBrief,
  explainerCorrection,
  explainerIssues,
  explainerModelReport,
  walkthroughOf,
} from "./explainer.ts";
import { requirementStore } from "./review-repository.ts";
import {
  labelled,
  SYNTHESIS_OUTPUT_SCHEMA,
  synthesisBrief,
  synthesisCorrection,
  synthesisIssues,
  synthesisModelReport,
  synthesized,
} from "./review-synthesis.ts";
import type { InspectionRecord } from "./review-tools.ts";
import {
  AttemptStopped,
  ModelCallFailed,
  type ReviewAnalysis,
  ReviewAnalysisError,
  type ReviewAnalysisInput,
  type ReviewAnalysisResult,
  ReviewSessionUnavailable,
} from "./review-worker.ts";
import {
  covers,
  recordsOf,
  SPEC_OUTPUT_SCHEMA,
  type SpecModelReport,
  sourceRecords,
  specBrief,
  specCorrection,
  specFindings,
  specIssues,
  specModelReport,
} from "./spec-review.ts";

/** What the model returns; coverage, inspection, evidence and the axis are decided by code. */
const modelReport = z.object({
  verdict: z.enum(["PASS", "FAIL", "INCOMPLETE"]),
  confidence: z.object({
    score: z.number().int().min(1).max(5),
    rationale: z.string().min(1).max(4000),
  }),
  explanation: z.string().min(1).max(4000),
  summary: z.string().min(1).max(600).optional(),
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
/** Eve's code for a model call that failed after its own retries. */
const MODEL_CALL_FAILED = "MODEL_CALL_FAILED";

export const REVIEW_OUTPUT_SCHEMA = z.toJSONSchema(modelReport) as Record<string, unknown>;

const STATIC_LIMIT =
  "Static inspection only: the reviewer read the code and did not install dependencies, build, run tests or scripts, or start the application.";

/** Model limitations restating what the reviewer always states itself. */
const STANDARD_LIMIT = /^(static inspection|no specification|ci (evidence|results))/i;

export interface ReviewAnalysisOptions {
  sessions: EveSessions;
  workspace: RepositoryWorkspace;
  /** Repository access for one attempt: the bridge's scoped capability in production. */
  sourceFor(input: ReviewAnalysisInput): RepositorySource;
  /** The bounded public page fetch for linked requirement pages. */
  fetchPage?: PublicPageFetch;
  /** Runs the explainer pass beside the review passes (default). Off, reports carry no walkthrough. */
  explain?: boolean;
  /**
   * How long a finished review waits for the explainer still running, before it cancels the
   * explainer's session and goes on without a walkthrough. 60 seconds by default.
   */
  explainerGraceMs?: number;
}

const DEFAULT_EXPLAINER_GRACE_MS = 60_000;

type Pass = "standards" | "spec" | "synthesis" | "explainer";

/** Eve's failure code for a turn that ended without the structured result it was asked for. */
const SCHEMA_NOT_FULFILLED = "OUTPUT_SCHEMA_NOT_FULFILLED";

/** Which Eve session served which pass of an attempt, so a resumed attempt reattaches each one. */
const passRecord = (root: string) =>
  attemptRecords<Partial<Record<Pass, string>>>(root, ".passes.json");

/**
 * Review analysis behind the worker's seam. It prepares the attempt's pinned snapshot, retrieves
 * the requirement sources the request references (trusted code, before any session; the model
 * never fetches), then runs independent fresh Eve sessions over the same snapshot: a Standards
 * pass against the project's rules and engineering correctness and, when some source could be
 * read, a Spec pass against those requirements within the PR's scope. When the Spec pass applied a
 * source, a synthesis session explains the whole change, merges equivalent findings and records
 * contradictions. An explainer session, which never sees the findings, writes a walkthrough of the
 * change for people beside them; when it cannot finish, the report carries none and the review
 * goes on. Code decides the rest: what the sessions' own tool results show was read, that
 * findings point at read files and existing lines and quote their requirement, every governing
 * rule edit and retrieved source is assessed, PASS falls to INCOMPLETE while required code, rules
 * or applied requirements went unread, a blocking finding is never dropped, and every unreadable,
 * ambiguous or unused source is disclosed rather than guessed at. Without a readable source the
 * Spec pass is skipped and the report is a general review that claims no spec compliance.
 */
export function reviewAnalysis(options: ReviewAnalysisOptions): ReviewAnalysis {
  const { sessions, workspace } = options;
  const fetchPage = options.fetchPage ?? publicPageFetcher();
  const requirementsOf = requirementStore(workspace.root);
  const passes = passRecord(workspace.root);

  return async (input) => {
    const { request, attemptId, signal, recordSession, resume } = input;
    const source = options.sourceFor(input);
    let snapshot: RepositorySnapshot;
    try {
      snapshot = await workspace.prepare({ attemptId, request, source, signal });
    } catch (error) {
      if (error instanceof SnapshotUnavailable) return unreviewable(request, error.message);
      if (error instanceof RepositoryAccessUnconfigured) {
        throw new ReviewAnalysisError(
          "config",
          `Repository access is not set up: ${error.message}`,
          "`pnpm factory bridge-access`, matching the bridge's REVIEWER_ACCESS_KEY",
        );
      }
      if (error instanceof RepositoryAccessRefused) {
        throw new ReviewAnalysisError(
          "access-refused",
          `Repository access refused: ${error.message}`,
        );
      }
      throw error;
    }
    const changed = await changedFiles(snapshot);
    const rules = await projectRules(snapshot, changed);
    let requirements = await requirementsOf.load(attemptId);
    if (!requirements) {
      requirements = await retrieveRequirements({
        request,
        ...(source.github ? { github: source.github } : {}),
        fetchPage,
        signal,
      });
      await requirementsOf.save(attemptId, requirements);
    }
    const retrieved = requirements.sources.filter((entry) => entry.status === "retrieved");

    // Board's record of the attempt's sessions is the authority; the local pass record only says
    // which pass each of them served.
    const recorded: Partial<Record<Pass, string>> = {};
    for (const [pass, sessionId] of Object.entries(
      (resume && (await passes.load(attemptId))) || {},
    )) {
      if (resume?.sessions.includes(sessionId)) recorded[pass as Pass] = sessionId;
    }
    if (resume && Object.keys(recorded).length === 0) {
      // An attempt from before passes were recorded ran one (Standards) session.
      const [only] = resume.sessions;
      if (resume.sessions.length === 1 && only) recorded.standards = only;
      else if (resume.sessions.length > 1) {
        throw new ReviewSessionUnavailable("the attempt's sessions are not recorded by pass");
      }
    }
    let recording = Promise.resolve();
    const remember = (pass: Pass, sessionId: string) => {
      recorded[pass] = sessionId;
      const snapshotOfRecord = { ...recorded };
      recording = recording.then(() => passes.save(attemptId, snapshotOfRecord)).catch(() => {});
    };

    const cancelWhenObsolete = (sessionId: string) => {
      const obsolete = () => {
        if (signal.reason instanceof AttemptStopped && signal.reason.why !== "stopping") {
          sessions.cancel(sessionId).catch(() => {});
        }
      };
      if (signal.aborted) obsolete();
      else signal.addEventListener("abort", obsolete, { once: true });
    };
    const settle = async (turn: Promise<EveTurn>, resumed: boolean): Promise<EveTurn> => {
      const settled = await turn.catch((error: unknown) => {
        if (error instanceof EveConfigError) throw new ReviewAnalysisError("config", error.message);
        if (error instanceof EveSessionUnavailable)
          throw new ReviewSessionUnavailable(error.message);
        throw error;
      });
      if (settled.outcome === "completed") return settled;
      // The model ended the turn without the structured report: the pass's correction asks for it.
      if (settled.failure?.code === SCHEMA_NOT_FULFILLED) return settled;
      const ended = `Eve session ${settled.sessionId} ${settled.outcome ?? "ended unsettled"}`;
      if (settled.failure?.category === "auth") {
        throw new ReviewAnalysisError(
          "auth",
          `${ended} (${settled.failure.code}): the model provider refused the model endpoint's login; renew the provider login where the model endpoint runs`,
        );
      }
      const failure = settled.failure ? `${ended} (${settled.failure.code})` : ended;
      // The worker checks the model to tell an endpoint that cannot serve it from this task.
      if (settled.failure?.code === MODEL_CALL_FAILED) throw new ModelCallFailed(failure);
      throw resumed ? new ReviewSessionUnavailable(failure) : new Error(failure);
    };

    /** Sessions still running for this attempt, cancelled when a sibling pass fails. */
    const running = new Set<string>();
    async function runPass<T>(
      pass: Pass,
      brief: () => string,
      outputSchema: Record<string, unknown>,
      check: (turn: EveTurn, calls: EveCall[]) => Promise<{ issues: string[]; value: T | null }>,
      correct: (issues: string[]) => string,
    ): Promise<{ value: T; sessionId: string; calls: EveCall[] }> {
      const resumed = recorded[pass];
      let turn: EveTurn;
      if (resumed) {
        cancelWhenObsolete(resumed);
        turn = await settle(sessions.resume(resumed, signal), true);
      } else {
        turn = await settle(
          sessions.start(
            brief(),
            attemptId,
            signal,
            (sessionId) => {
              running.add(sessionId);
              recordSession(sessionId);
              remember(pass, sessionId);
              cancelWhenObsolete(sessionId);
            },
            { outputSchema },
          ),
          false,
        );
      }
      const sessionId = turn.sessionId;
      const calls = [...turn.calls];
      let answer = await check(turn, calls);
      if (answer.issues.length > 0) {
        const corrected = await settle(
          sessions.send(sessionId, correct(answer.issues), 1, signal, { outputSchema }),
          Boolean(resumed),
        );
        calls.push(...corrected.calls);
        answer = await check(corrected, calls);
      }
      running.delete(sessionId);
      if (answer.issues.length > 0 || answer.value === null) {
        throw new Error(
          `${pass} report rejected after one correction: ${answer.issues.slice(0, 5).join("; ")}`,
        );
      }
      return { value: answer.value, sessionId, calls };
    }

    const standardsPass = runPass(
      "standards",
      () => reviewBrief(request, snapshot, attemptId, changed, rules, requirements),
      REVIEW_OUTPUT_SCHEMA,
      async (latest, allCalls) => {
        const parsed = structured(modelReport, latest);
        if (!parsed.success) return { issues: [parsed.issue], value: null };
        const model = parsed.data;
        const inspection = inspectionOf(allCalls, changed, rules);
        const issues = [
          ...(await locationIssues(snapshot, model.findings, inspection.files, changed)),
          ...ruleChangeIssues(model, rules),
          ...verdictIssues(model.verdict, model.findings),
          ...model.findings
            .filter((finding) => finding.severity === "blocking" && !finding.source)
            .map(
              (finding) =>
                `blocking finding "${finding.title.slice(0, 80)}" must name in source the project rule it violates, or the correctness property it breaks`,
            ),
        ];
        return { issues, value: issues.length === 0 ? { model, inspection } : null };
      },
      correction,
    );
    const specPass =
      retrieved.length === 0
        ? null
        : runPass(
            "spec",
            () => specBrief(request, snapshot, attemptId, changed, requirements),
            SPEC_OUTPUT_SCHEMA,
            async (latest, allCalls) => {
              const parsed = structured(specModelReport, latest);
              if (!parsed.success) return { issues: [parsed.issue], value: null };
              const model = parsed.data;
              const files = inspectionOf(allCalls, changed, []).files;
              const issues = [
                ...specIssues(model, requirements),
                ...(await locationIssues(snapshot, model.findings, files, changed)),
              ];
              return { issues, value: issues.length === 0 ? { model, files } : null };
            },
            specCorrection,
          );
    // The explainer never fails the attempt: without its walkthrough the review is still whole.
    const explainerPass =
      options.explain === false
        ? Promise.resolve(null)
        : runPass(
            "explainer",
            () => explainerBrief(request, snapshot, attemptId, changed),
            EXPLAINER_OUTPUT_SCHEMA,
            async (latest) => {
              const parsed = structured(explainerModelReport, latest);
              if (!parsed.success) return { issues: [parsed.issue], value: null };
              const issues = explainerIssues(parsed.data);
              return { issues, value: issues.length === 0 ? parsed.data : null };
            },
            explainerCorrection,
          ).catch(() => null);
    let standards: Awaited<typeof standardsPass>;
    let spec: Awaited<NonNullable<typeof specPass>> | null;
    try {
      [standards, spec] = await Promise.all([standardsPass, specPass]);
    } catch (error) {
      // A pass that cannot finish fails the attempt: stop its sibling spending inference. An
      // aborted attempt is left to its own handling (a stopping reviewer keeps sessions to resume).
      if (!signal.aborted) {
        for (const sessionId of running) sessions.cancel(sessionId).catch(() => {});
      }
      await Promise.allSettled([standardsPass, specPass, explainerPass]);
      throw error;
    }

    const standardsFindings = toFindings(standards.value.model.findings);
    const appliedSpec =
      spec?.value.model.sources.some((entry) => entry.assessment === "applied") ?? false;
    const specOnAxis = spec && appliedSpec ? specFindings(spec.value.model, requirements) : [];
    let findings = [...standardsFindings, ...specOnAxis];
    let contradictions: ReviewContradiction[] = [];
    let explanation = standards.value.model.explanation;
    let summary = standards.value.model.summary;
    let confidence = standards.value.model.confidence;
    const modelLimitations = [
      ...standards.value.model.limitations,
      ...(spec?.value.model.limitations ?? []),
    ];
    const sessionIds = [standards.sessionId, ...(spec ? [spec.sessionId] : [])];
    let synthesisCalls: EveCall[] = [];
    if (spec && appliedSpec) {
      const labels = labelled(standardsFindings, specOnAxis);
      const done = await runPass(
        "synthesis",
        () =>
          synthesisBrief({
            attemptId,
            headSha: snapshot.headSha,
            standards: {
              verdict: standards.value.model.verdict,
              rationale: standards.value.model.confidence.rationale,
              explanation: standards.value.model.explanation,
              findings: standardsFindings,
            },
            spec: {
              verdict: spec.value.model.verdict,
              rationale: spec.value.model.confidence.rationale,
              scope: spec.value.model.scope,
              findings: specOnAxis,
            },
            findings: labels,
          }),
        SYNTHESIS_OUTPUT_SCHEMA,
        async (latest) => {
          const parsed = structured(synthesisModelReport, latest);
          if (!parsed.success) return { issues: [parsed.issue], value: null };
          const issues = synthesisIssues(parsed.data, labels);
          return { issues, value: issues.length === 0 ? parsed.data : null };
        },
        synthesisCorrection,
      );
      const applied = synthesized(done.value, labels);
      findings = applied.findings;
      contradictions = applied.contradictions;
      explanation = done.value.explanation;
      summary = done.value.summary ?? summary;
      confidence = done.value.confidence;
      modelLimitations.push(...done.value.limitations);
      sessionIds.push(done.sessionId);
      synthesisCalls = done.calls;
    }
    // The review is whole now: the explainer gets a short grace, never the rest of the deadline.
    let grace: NodeJS.Timeout | undefined;
    const late = new Promise<"late">((resolve) => {
      grace = setTimeout(
        () => resolve("late"),
        options.explainerGraceMs ?? DEFAULT_EXPLAINER_GRACE_MS,
      );
    });
    const waited = await Promise.race([explainerPass, late]);
    clearTimeout(grace);
    if (waited === "late" && recorded.explainer) {
      // Bounded (Eve's cancel call has its own 5 s limit), so it stops spending inference.
      await sessions.cancel(recorded.explainer).catch(() => {});
    }
    const explained = waited === "late" ? null : waited;
    // Its session is the attempt's whether or not it finished, so the report can trace it.
    if (recorded.explainer) sessionIds.push(recorded.explainer);
    await recording;

    const result = assemble({
      request,
      snapshot,
      requirements,
      standards: standards.value,
      spec: spec && { ...spec.value, calls: spec.calls },
      appliedSpec,
      findings,
      contradictions,
      explanation,
      ...(summary ? { summary } : {}),
      ...(explained ? { walkthrough: walkthroughOf(explained.value) } : {}),
      confidence,
      modelLimitations,
      sessionIds,
      extraFiles: [
        ...(spec?.value.files ?? []),
        ...inspectionOf(synthesisCalls, changed, []).files,
      ],
    });
    const checked = reviewReport.safeParse({
      schema: REVIEW_REPORT_SCHEMA,
      binding: bindingOf(input),
      ...result,
    });
    if (!checked.success) {
      throw new Error(
        `Review report failed the contract: ${checked.error.issues
          .slice(0, 5)
          .map((issue) => issue.message)
          .join("; ")}`,
      );
    }
    return result;
  };
}

/** A turn's structured result (or a JSON object in its reply), parsed against a pass's schema. */
function structured<T>(
  schema: z.ZodType<T>,
  turn: EveTurn,
): { success: true; data: T } | { success: false; issue: string } {
  if (turn.outcome !== "completed") {
    return {
      success: false,
      issue:
        "the turn ended without returning the structured report: return the complete report as the structured result",
    };
  }
  const parsed = schema.safeParse(turn.result ?? jsonIn(turn.reply));
  if (parsed.success) return { success: true, data: parsed.data };
  return {
    success: false,
    issue: `the report did not match the required structure (${parsed.error.issues
      .slice(0, 3)
      .map((issue) => `${issue.path.join(".") || "report"}: ${issue.message}`)
      .join("; ")})`,
  };
}

function verdictIssues(verdict: string, findings: { severity: string }[]): string[] {
  const blocking = findings.some((finding) => finding.severity === "blocking");
  if (verdict === "FAIL" && !blocking) return ["a FAIL verdict needs a blocking finding"];
  if (verdict === "PASS" && blocking) return ["a PASS verdict cannot keep blocking findings"];
  return [];
}

function toFindings(findings: ModelReport["findings"]): ReviewFinding[] {
  return findings.map((finding) => ({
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

/** Spec coverage of a review that never reached its passes: nothing was retrieved or reviewed. */
function unreviewedSpec(request: ReviewRequest): "unavailable" | "not-performed" {
  return request.requirements.length === 0 ? "unavailable" : "not-performed";
}

const GENERAL_ONLY =
  "this is a general review against the repository's own rules and engineering correctness, not a spec review";

const NO_SPECIFICATION = `No specification is linked to this PR: ${GENERAL_ONLY}.`;

/** What the report says about Spec coverage and each source, decided from what was retrieved and assessed. */
function specStatements(
  requirements: RetrievedRequirements,
  sources: RequirementSource[],
  applied: boolean,
): string[] {
  if (sources.length === 0) return [NO_SPECIFICATION];
  const label = (source: RequirementSource) => `${source.id} (${source.url})`;
  const statements: string[] = [];
  const retrieved = sources.filter((source) => source.status === "retrieved");
  if (retrieved.length === 0) {
    statements.push(`No linked requirement source could be read: ${GENERAL_ONLY}.`);
  } else if (!applied) {
    statements.push(
      `No linked source states requirements for this change, so no spec compliance is claimed: ${GENERAL_ONLY}.`,
    );
  } else {
    const used = retrieved.filter((source) => source.assessment?.use === "applied");
    statements.push(
      `Spec review against ${used.map(label).join(", ")} within the scope the change affects and claims to finish; requirements outside that scope were not reviewed as missing.`,
    );
  }
  for (const source of sources) {
    if (source.status === "inaccessible") {
      statements.push(
        `${label(source)} could not be read: ${source.detail}. Its requirements were not reviewed.`,
      );
      continue;
    }
    const use = source.assessment?.use;
    if (use && use !== "applied") {
      statements.push(
        `${label(source)} was not reviewed against as requirements (${use}): ${source.assessment?.detail}`,
      );
    }
    if (use === "applied" && source.version?.truncated) {
      statements.push(
        `${label(source)} was truncated at retrieval: only its first ${source.version.bytes} bytes were available.`,
      );
    } else if (use === "applied" && source.read !== "complete") {
      statements.push(
        `${label(source)} was ${source.read === "none" ? "not read" : "only partly read"} by the Spec pass.`,
      );
    }
  }
  if (requirements.description?.status === "unavailable" && retrieved.length > 0) {
    statements.push(
      `The PR description could not be read (${requirements.description.detail}), so its stated scope was not considered.`,
    );
  }
  return statements;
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
  const records: InspectionRecord[] = recordsOf(calls).filter(
    (record) => record.scope !== "requirement",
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
  snapshot: RepositorySnapshot,
  findings: {
    title: string;
    location?:
      | { path: string; line?: number | undefined; endLine?: number | undefined }
      | undefined;
  }[],
  files: string[],
  changed: ChangedFile[],
): Promise<string[]> {
  const issues: string[] = [];
  const inspected = new Set(files);
  for (const { location, title } of findings) {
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

interface AssembleInput {
  request: ReviewRequest;
  snapshot: RepositorySnapshot;
  requirements: RetrievedRequirements;
  standards: { model: ModelReport; inspection: ReviewInspection };
  spec: { model: SpecModelReport; calls: EveCall[] } | null;
  appliedSpec: boolean;
  findings: ReviewFinding[];
  contradictions: ReviewContradiction[];
  explanation: string;
  summary?: string;
  walkthrough?: ReviewWalkthrough;
  confidence: ModelReport["confidence"];
  modelLimitations: string[];
  sessionIds: string[];
  /** Snapshot files the Spec and synthesis sessions read besides the Standards pass's. */
  extraFiles: string[];
}

/** An axis's result: blocking findings decide FAIL; otherwise unread required material or the pass's own INCOMPLETE. */
function axisVerdict(
  stated: "PASS" | "FAIL" | "INCOMPLETE",
  blocking: boolean,
  gaps: boolean,
): "PASS" | "FAIL" | "INCOMPLETE" {
  if (blocking) return "FAIL";
  return stated === "INCOMPLETE" || gaps ? "INCOMPLETE" : "PASS";
}

/** The report from both passes and synthesis; every coverage, verdict and disclosure decided by code. */
function assemble(input: AssembleInput): ReviewAnalysisResult {
  const { snapshot, requirements, standards, spec, appliedSpec, findings } = input;
  const inspection = standards.inspection;
  const sources = sourceRecords(requirements, spec);
  const blockingOn = (axis: "standards" | "spec") =>
    findings.some(
      (finding) =>
        (finding.axis === axis && finding.severity === "blocking") ||
        finding.merged?.some((entry) => entry.axis === axis && entry.severity === "blocking"),
    );
  const limitations = [STATIC_LIMIT, ...specStatements(requirements, sources, appliedSpec)];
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
  const standardsVerdict = axisVerdict(
    standards.model.verdict,
    blockingOn("standards"),
    inspection.gaps.length > 0,
  );
  if (standards.model.verdict === "PASS" && standardsVerdict === "INCOMPLETE") {
    limitations.push(
      `Verdict lowered from PASS to INCOMPLETE: required material was not fully inspected (${inspection.gaps.map((gap) => gap.path).join(", ")}).`,
    );
  }
  let specVerdict: "PASS" | "FAIL" | "INCOMPLETE" | undefined;
  if (spec && appliedSpec) {
    const unread = sources.filter(
      (source) =>
        source.assessment?.use === "applied" &&
        (source.version?.truncated || source.read !== "complete"),
    );
    specVerdict = axisVerdict(spec.model.verdict, blockingOn("spec"), unread.length > 0);
    if (spec.model.verdict === "PASS" && specVerdict === "INCOMPLETE") {
      limitations.push(
        `Spec result lowered from PASS to INCOMPLETE: applied requirement sources were not available or read in full (${unread.map((source) => source.id).join(", ")}).`,
      );
    }
  }
  for (const contradiction of input.contradictions) {
    if (contradiction.resolution === "unresolved") {
      limitations.push(`Unresolved contradiction: ${contradiction.detail}`);
    }
  }
  const verdict = findings.some((finding) => finding.severity === "blocking")
    ? "FAIL"
    : [standardsVerdict, specVerdict].includes("INCOMPLETE")
      ? "INCOMPLETE"
      : "PASS";
  // The standard statements above are the reviewer's own; the model's versions would repeat them.
  for (const limit of input.modelLimitations) {
    if (!STANDARD_LIMIT.test(limit.trim()) && !limitations.includes(limit)) limitations.push(limit);
  }
  const files = [...new Set([...inspection.files, ...input.extraFiles])].sort();
  return {
    verdict,
    confidence: input.confidence,
    explanation: input.explanation,
    ...(input.summary ? { summary: input.summary } : {}),
    ...(input.walkthrough ? { walkthrough: input.walkthrough } : {}),
    coverage: { standards: "performed", spec: appliedSpec ? "performed" : "unavailable" },
    findings,
    limitations: limitations.slice(0, 50).map((text) => text.slice(0, 1000)),
    sessions: input.sessionIds,
    inspection: { files: files.slice(0, 2000), gaps: inspection.gaps.slice(0, 500) },
    ruleChanges: standards.model.ruleChanges,
    externalEvidence: snapshot.ci
      ? [{ kind: "ci", source: snapshot.ci.source, summary: snapshot.ci.summary }]
      : [],
    assessments: {
      standards: { verdict: standardsVerdict, rationale: standards.model.confidence.rationale },
      ...(spec && specVerdict
        ? { spec: { verdict: specVerdict, rationale: spec.model.confidence.rationale } }
        : {}),
    },
    ...(sources.length > 0
      ? {
          specification: {
            ...(spec && appliedSpec ? { scope: spec.model.scope } : {}),
            ...(requirements.description
              ? {
                  description:
                    requirements.description.status === "retrieved"
                      ? {
                          status: "retrieved" as const,
                          version: {
                            updatedAt: requirements.description.updatedAt,
                            sha256: requirements.description.sha256,
                          },
                        }
                      : {
                          status: "unavailable" as const,
                          detail: requirements.description.detail,
                        },
                }
              : {}),
            sources,
          },
        }
      : {}),
    ...(input.contradictions.length > 0 ? { contradictions: input.contradictions } : {}),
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
    coverage: { standards: "not-performed", spec: unreviewedSpec(request) },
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
  snapshot: RepositorySnapshot,
  attemptId: string,
  changed: ChangedFile[],
  rules: ProjectRule[],
  requirements: RetrievedRequirements,
): string {
  const { pullRequest, repository } = request;
  const specRuns = requirements.sources.some((source) => source.status === "retrieved");
  const limitation = specRuns
    ? "Linked requirements are reviewed in a separate, independent Spec pass: review this change against the project's rules and engineering correctness."
    : (specStatements(requirements, requirements.sources, false)[0] ?? NO_SPECIFICATION);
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
    "This is the Standards pass. Read every material changed file's diff in full (page with nextOffset until it is null), read every required rule in full at the base, consult accepted ADRs and surrounding code where relevant, then return the report.",
  ].join("\n");
}
