import {
  EveConfigError,
  type EveSessions,
  type EveTurn,
} from "@access-guild/agent-runtime/eve-session";
import type { ReviewRequest } from "@access-guild/contracts";
import {
  REVIEW_REPORT_SCHEMA,
  type RequirementSource,
  reviewReport,
} from "@access-guild/contracts/review-report";
import {
  type ChangedFile,
  changedFiles,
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
  type RetrievedSource,
  retrieveRequirements,
} from "@access-guild/repository-snapshot/requirement-sources";
import {
  RepositoryAccessRefused,
  type RepositorySource,
  type RepositoryWorkspace,
  SnapshotUnavailable,
} from "@access-guild/repository-snapshot/workspace";
import {
  AttemptStopped,
  ModelCallFailed,
  type ReviewAnalysis,
  ReviewAnalysisError,
  type ReviewAnalysisInput,
  type ReviewAnalysisResult,
} from "../board/review-worker.ts";
import { type ReadEntry, readLog, requirementStore } from "../workspace/review-repository.ts";
import {
  AGENT_REPORT_SCHEMA,
  type AgentReport,
  agentReport,
  inspectionOf,
  type ReviewFacts,
  reportIssues,
  requirementReads,
} from "./report-checks.ts";

const MODEL_CALL_FAILED = "MODEL_CALL_FAILED";
const SCHEMA_NOT_FULFILLED = "OUTPUT_SCHEMA_NOT_FULFILLED";
const MAX_CORRECTIONS = 2;

const STATIC_LIMIT =
  "Static inspection only: the reviewer read the code and did not install dependencies, build, run tests or scripts, or start the application.";

const STANDARD_LIMIT = /^(static inspection|no specification|ci (evidence|results))/i;

export interface ReviewAnalysisOptions {
  sessions: EveSessions;
  workspace: RepositoryWorkspace;
  sourceFor(input: ReviewAnalysisInput): RepositorySource;
  fetchPage?: PublicPageFetch;
}

export function reviewAnalysis(options: ReviewAnalysisOptions): ReviewAnalysis {
  const { sessions, workspace } = options;
  const fetchPage = options.fetchPage ?? publicPageFetcher();
  const requirementsOf = requirementStore(workspace.root);
  const reads = readLog(workspace.root);

  return async (input) => {
    const { request, attemptId, signal, recordSession } = input;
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
          "`pnpm factory setup`",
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
    const requirements = await retrieveRequirements({
      request,
      ...(source.github ? { github: source.github } : {}),
      fetchPage,
      signal,
    });
    await requirementsOf.save(attemptId, requirements);
    const facts: ReviewFacts = { snapshot, changed, rules, requirements };

    let sessionId: string | null = null;
    const cancelWhenObsolete = (id: string) => {
      const obsolete = () => {
        if (signal.reason instanceof AttemptStopped && signal.reason.why !== "stopping") {
          sessions.cancel(id).catch(() => {});
        }
      };
      if (signal.aborted) obsolete();
      else signal.addEventListener("abort", obsolete, { once: true });
    };

    let turn = await settle(
      sessions.start(
        reviewBrief(request, attemptId, facts),
        attemptId,
        signal,
        (id) => {
          sessionId = id;
          recordSession(id);
          cancelWhenObsolete(id);
        },
        { outputSchema: AGENT_REPORT_SCHEMA },
      ),
    );
    sessionId = turn.sessionId;

    for (let corrections = 0; ; corrections++) {
      const checked = await check(turn, await reads.load(attemptId), facts, input, sessionId);
      if (checked.issues.length === 0 && checked.result) return checked.result;
      if (corrections === MAX_CORRECTIONS) {
        throw new Error(
          `review report rejected after ${MAX_CORRECTIONS} corrections: ${checked.issues.slice(0, 5).join("; ")}`,
        );
      }
      turn = await settle(
        sessions.send(sessionId, correction(checked.issues), corrections + 1, signal, {
          outputSchema: AGENT_REPORT_SCHEMA,
        }),
      );
    }
  };
}

async function settle(turn: Promise<EveTurn>): Promise<EveTurn> {
  const settled = await turn.catch((error: unknown) => {
    if (error instanceof EveConfigError) throw new ReviewAnalysisError("config", error.message);
    throw error;
  });
  if (settled.outcome === "completed") return settled;
  if (settled.failure?.code === SCHEMA_NOT_FULFILLED) return settled;
  const ended = `Eve session ${settled.sessionId} ${settled.outcome ?? "ended unsettled"}`;
  if (settled.failure?.category === "auth") {
    throw new ReviewAnalysisError(
      "auth",
      `${ended} (${settled.failure.code}): the model provider refused the model API's login; renew the provider login where the model API runs`,
    );
  }
  const failure = settled.failure ? `${ended} (${settled.failure.code})` : ended;
  if (settled.failure?.code === MODEL_CALL_FAILED) throw new ModelCallFailed(failure);
  throw new Error(failure);
}

async function check(
  turn: EveTurn,
  reads: ReadEntry[],
  facts: ReviewFacts,
  input: ReviewAnalysisInput,
  sessionId: string,
): Promise<{ issues: string[]; result: ReviewAnalysisResult | null }> {
  if (turn.outcome !== "completed") {
    return {
      issues: ["the turn ended without the structured report: return the complete report"],
      result: null,
    };
  }
  const parsed = agentReport.safeParse(turn.result ?? jsonIn(turn.reply));
  if (!parsed.success) {
    return {
      issues: parsed.error.issues
        .slice(0, 10)
        .map((issue) => `${issue.path.join(".") || "report"}: ${issue.message}`),
      result: null,
    };
  }
  const report = parsed.data;
  const issues = await reportIssues(report, reads, facts);
  const result = completed(report, reads, facts, sessionId);
  const contract = reviewReport.safeParse({
    schema: REVIEW_REPORT_SCHEMA,
    binding: bindingOf(input),
    ...result,
  });
  if (!contract.success) {
    for (const issue of contract.error.issues.slice(0, 10)) {
      const message = `${issue.path.join(".") || "report"}: ${issue.message}`;
      if (!issues.includes(message)) issues.push(message);
    }
  }
  return { issues, result: issues.length === 0 ? result : null };
}

function completed(
  report: AgentReport,
  reads: ReadEntry[],
  facts: ReviewFacts,
  sessionId: string,
): ReviewAnalysisResult {
  const { snapshot, requirements } = facts;
  const inspection = inspectionOf(reads, facts, report.depth);
  const sources = sourceRecords(requirements, reads, report);
  const applied = sources.some((entry) => entry.assessment?.use === "applied");
  const limitations = [STATIC_LIMIT, ...specStatements(requirements, sources, applied)];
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
  for (const limit of report.limitations) {
    if (!STANDARD_LIMIT.test(limit.trim()) && !limitations.includes(limit)) limitations.push(limit);
  }
  const sessionIds = [
    sessionId,
    ...new Set(
      reads.flatMap((read) =>
        read.sessionId && read.sessionId !== sessionId ? [read.sessionId] : [],
      ),
    ),
  ];
  const urls = new Map(requirements.sources.map((entry) => [entry.id, entry.url]));
  return {
    verdict: report.verdict,
    confidence: report.confidence,
    explanation: report.explanation,
    ...(report.summary ? { summary: report.summary } : {}),
    ...(report.walkthrough ? { walkthrough: report.walkthrough } : {}),
    coverage: { standards: "performed", spec: applied ? "performed" : "unavailable" },
    findings: report.findings.map((finding) => ({
      ...finding,
      ...(finding.requirement && !finding.source
        ? {
            source:
              `${finding.requirement.source} (${urls.get(finding.requirement.source) ?? "?"}): "${finding.requirement.quote}"`.slice(
                0,
                500,
              ),
          }
        : {}),
    })),
    limitations: limitations.slice(0, 50).map((limit) => limit.slice(0, 1000)),
    sessions: sessionIds,
    inspection: { files: inspection.files.slice(0, 2000), gaps: inspection.gaps.slice(0, 500) },
    ruleChanges: report.ruleChanges,
    externalEvidence: snapshot.ci
      ? [{ kind: "ci", source: snapshot.ci.source, summary: snapshot.ci.summary }]
      : [],
    ...(report.assessments ? { assessments: report.assessments } : {}),
    ...(sources.length > 0
      ? {
          specification: {
            ...(report.specification && applied ? { scope: report.specification.scope } : {}),
            ...(requirements.description ? { description: descriptionRecord(requirements) } : {}),
            sources,
          },
        }
      : {}),
    ...(report.contradictions?.length ? { contradictions: report.contradictions } : {}),
  };
}

function descriptionRecord({ description }: RetrievedRequirements) {
  if (!description) return undefined;
  return description.status === "retrieved"
    ? {
        status: "retrieved" as const,
        version: { updatedAt: description.updatedAt, sha256: description.sha256 },
      }
    : { status: "unavailable" as const, detail: description.detail };
}

function sourceRecords(
  requirements: RetrievedRequirements,
  reads: ReadEntry[],
  report: AgentReport,
): RequirementSource[] {
  const read = requirementReads(reads, requirements);
  return requirements.sources.map(({ text: _, ...source }) => {
    const assessment = report.specification?.sources.find((entry) => entry.id === source.id);
    return {
      ...source,
      ...(source.status === "retrieved" ? { read: read.get(source.id) ?? "none" } : {}),
      ...(source.status === "retrieved" && assessment
        ? { assessment: { use: assessment.assessment, detail: assessment.detail } }
        : {}),
    };
  });
}

const GENERAL_ONLY =
  "this is a general review against the repository's own rules and engineering correctness, not a spec review";

const NO_SPECIFICATION = `No specification is linked to this PR: ${GENERAL_ONLY}.`;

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
        `${label(source)} was ${source.read === "none" ? "not read" : "only partly read"} by the spec subagent.`,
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

function jsonIn(reply: string): unknown {
  const fenced = reply.match(/```(?:json)?\s*\n([\s\S]*?)\n```/)?.[1];
  const text = fenced ?? reply.slice(reply.indexOf("{"), reply.lastIndexOf("}") + 1);
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function unreviewable(request: ReviewRequest, reason: string): ReviewAnalysisResult {
  return {
    verdict: "INCOMPLETE",
    confidence: {
      score: 1,
      rationale: "No code was inspected, so there is no basis for confidence in the change.",
    },
    explanation: `The pinned snapshot of ${request.repository.fullName}#${request.pullRequest.number} could not be obtained, so the change was not reviewed.`,
    coverage: {
      standards: "not-performed",
      spec: request.requirements.length === 0 ? "unavailable" : "not-performed",
    },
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
    "Read or delegate what you still need, fix these points, and return the complete report again.",
  ].join("\n");
}

const describeFile = (file: ChangedFile) =>
  `- ${JSON.stringify(file.path)} (${file.status}${file.oldPath ? ` from ${JSON.stringify(file.oldPath)}` : ""}; ${file.readability}; +${file.additions ?? "?"} -${file.deletions ?? "?"}${file.reason ? `: ${file.reason}` : ""})`;

const describeRule = (rule: ProjectRule) =>
  `- ${JSON.stringify(rule.path)} (${rule.kind}${rule.required ? ", required reading" : ""}${rule.at === "head" ? ", added by this PR" : ""}${rule.changedByPr ? `, changed by this PR: ${rule.changedByPr}` : ""}${rule.status ? `, status ${rule.status}` : ""})`;

const describeSource = (source: RetrievedSource) =>
  source.status === "retrieved"
    ? `- ${source.id}: ${source.kind} ${source.url} (retrieved; ${source.text?.length ?? 0} characters${source.version?.truncated ? "; truncated at retrieval" : ""})`
    : `- ${source.id}: ${source.kind} ${source.url} (could not be read: ${source.detail})`;

function reviewBrief(request: ReviewRequest, attemptId: string, facts: ReviewFacts): string {
  const { snapshot, changed, rules, requirements } = facts;
  const { pullRequest, repository } = request;
  const description = requirements.description;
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
      ? `Governing project rules (the target branch is the baseline):\n${rules.map(describeRule).join("\n")}`
      : "The repository has no agent guide, coding standards, glossary or ADRs: review against engineering correctness and say so.",
    "",
    snapshot.ci
      ? `Existing CI results are available as external evidence (read_ci_evidence): ${snapshot.ci.summary}.`
      : `Existing CI results are not available: ${snapshot.ciUnavailable ?? "none could be read"}.`,
    "",
    requirements.sources.length > 0
      ? `Requirement sources (read_requirement_source):\n${requirements.sources.map(describeSource).join("\n")}`
      : "No requirement source is linked: this is a general review, not a spec review.",
    ...(description
      ? [
          description.status === "retrieved"
            ? `The PR description is "PR" (author-stated intent, not a requirement).`
            : `The PR description could not be read: ${description.detail}.`,
        ]
      : []),
  ].join("\n");
}
