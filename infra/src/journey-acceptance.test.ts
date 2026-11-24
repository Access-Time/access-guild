import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { delivery, pullRequestEvent, WEBHOOK_SECRET } from "@access-guild/github/deliveries";
import {
  BRIDGE_PRINCIPAL,
  REVIEWER_ACTOR,
  type Rehearsal,
  startRehearsal,
} from "@access-guild/github/rehearsal";
import {
  type ReviewAnalysisInput,
  type ReviewAnalysisResult,
  type ReviewWorker,
  startReviewWorker,
} from "@access-guild/reviewer/review-worker";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  COMPANION_RUNS,
  type JourneyAcceptanceDependencies,
  type JourneyAcceptanceOptions,
  journeyAcceptance,
} from "./journey-acceptance.ts";

/**
 * Rehearses `pnpm factory journey-verify` against local doubles: the built bridge functions, the
 * GitHub double, a local Board and the reviewer's real Board worker, whose review analysis is a
 * deterministic stand-in (real Eve analysis is `verify --review`). The command's evidence calls
 * it a rehearsal and blocks it from passing: it is never deployed acceptance.
 */
const PATCH =
  "@@ -1,2 +1,5 @@\n export function refund(amount) {\n+  if (amount < 0) throw new Error();\n+  pay(amount);\n+  return amount;\n }";
const repo = { owner: "acme", repo: "web", repositoryId: 1001, baseSha: "b".repeat(40) };
const files = [{ filename: "src/refund.ts", patch: PATCH }];
const GENERAL = { ...repo, number: 41, headSha: "4".repeat(40), files };
const SPEC = { ...repo, number: 42, headSha: "5".repeat(40), files, body: "Closes #3" };
const INCOMPLETE = { ...repo, number: 43, headSha: "6".repeat(40), files };

const generalReview: ReviewAnalysisResult = {
  verdict: "FAIL",
  confidence: { score: 4, rationale: "The unchecked payment is in the diff." },
  explanation: "Adds a refund guard; a zero amount still reaches the payment provider.",
  coverage: { standards: "performed", spec: "unavailable" },
  findings: [
    {
      axis: "standards",
      severity: "blocking",
      title: "Zero refund accepted",
      detail: "A zero amount reaches the payment provider.",
      location: { path: "src/refund.ts", line: 3 },
      source: "AGENTS.md: validate money at the boundary",
    },
  ],
  limitations: ["Static inspection only: no project checks were run."],
  sessions: [],
  inspection: { files: ["src/refund.ts", "AGENTS.md"], gaps: [] },
  ruleChanges: [],
};

const specReview: ReviewAnalysisResult = {
  ...generalReview,
  coverage: { standards: "performed", spec: "performed" },
  assessments: {
    standards: { verdict: "FAIL", rationale: "One money rule is broken." },
    spec: { verdict: "FAIL", rationale: "The refund window is missing." },
  },
  specification: {
    scope: "Phase 1 refunds.",
    sources: [
      {
        id: "R1",
        kind: "issue",
        url: "https://github.com/acme/web/issues/3",
        status: "retrieved",
        version: {
          retrievedAt: "2026-11-24T10:00:00.000Z",
          sha256: "d".repeat(64),
          bytes: 120,
          truncated: false,
        },
        read: "complete",
        assessment: { use: "applied", detail: "States the phase 1 requirements." },
      },
    ],
  },
  findings: [
    ...generalReview.findings,
    {
      axis: "spec",
      severity: "blocking",
      title: "Refund window not enforced",
      detail: "Refunds after 30 days are accepted.",
      location: { path: "src/refund.ts", line: 4 },
      requirement: { source: "R1", quote: "Refunds are allowed within 30 days." },
    },
  ],
};

let rehearsal: Rehearsal;
let worker: ReviewWorker | undefined;
const sessions = new Map<string, string[]>();

/** The deterministic stand-in for Eve analysis, by seeded PR. */
async function analysis(input: ReviewAnalysisInput): Promise<ReviewAnalysisResult> {
  const session = `ses_${input.attemptId}`;
  input.recordSession(session);
  sessions.set(input.attemptId, [session]);
  const pr = input.request.pullRequest.number;
  if (pr === INCOMPLETE.number) throw new Error("the changed code could not be read");
  return { ...(pr === SPEC.number ? specReview : generalReview), sessions: [session] };
}

function options(overrides: Partial<JourneyAcceptanceOptions> = {}): JourneyAcceptanceOptions {
  return {
    kind: "rehearsal",
    url: new URL(rehearsal.webhookUrl).origin,
    repository: "acme/web",
    webhookSecret: WEBHOOK_SECRET,
    producer: BRIDGE_PRINCIPAL,
    reviewerActor: REVIEWER_ACTOR,
    channel: "review",
    generalPr: GENERAL.number,
    specPr: SPEC.number,
    incompletePr: INCOMPLETE.number,
    disallowedRepository: "acme/secret-project",
    intakeWaitSeconds: 0,
    waitSeconds: 600,
    deniedWaitSeconds: 1,
    githubApiUrl: rehearsal.github.url,
    githubToken: "operator-read-token-not-a-real-one",
    ...overrides,
  };
}

function dependencies(
  overrides: Partial<JourneyAcceptanceDependencies> = {},
): JourneyAcceptanceDependencies {
  return {
    board: rehearsal.team,
    reviewerRunning: () => worker !== undefined,
    startReviewer: async () => {
      worker = startReviewWorker({
        board: rehearsal.team.as("reviewer"),
        channel: "review",
        trustedProducer: BRIDGE_PRINCIPAL,
        analysis,
        retryDelayMs: 0,
        scanIntervalMs: 200,
        log: () => {},
      });
      return "gpt-rehearsal";
    },
    reviewerSettings: () => ({
      BOARD_REVIEW_CHANNEL: "review",
      BOARD_TRUSTED_PRODUCER: BRIDGE_PRINCIPAL,
      GITHUB_BRIDGE_URL: `${new URL(rehearsal.webhookUrl).origin}/api/github/repository-access`,
    }),
    composeServices: () => ["proxy", "reviewer"],
    sessionsForAttempt: (attempt) => sessions.get(attempt) ?? [],
    readEvidence: () => ({ checks: [{ name: "recorded", status: "PASS" }] }),
    registeredWatchers: async () => ["github-publisher"],
    // The double serves reads only to its own installation tokens: the latest one stands in for
    // the operator's read token at GitHub.
    fetch: (input, init) =>
      String(input).startsWith(rehearsal.github.url)
        ? fetch(input, {
            ...init,
            headers: {
              ...(init?.headers as Record<string, string>),
              authorization: `Bearer ${rehearsal.github.mintedTokens.at(-1)}`,
            },
          })
        : fetch(input, init),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, Math.min(ms, 200))),
    ...overrides,
  };
}

beforeAll(async () => {
  rehearsal = await startRehearsal();
  rehearsal.github.install(77, [repo.repositoryId], {
    metadata: "read",
    pull_requests: "write",
    contents: "read",
  });
  // GitHub's own deliveries of the seeded PRs, with the reviewer stopped.
  for (const pr of [GENERAL, SPEC, INCOMPLETE]) {
    rehearsal.github.addPullRequest(pr);
    const sent = delivery(pullRequestEvent(pr));
    const admitted = await fetch(rehearsal.webhookUrl, {
      method: "POST",
      headers: sent.headers,
      body: await sent.text(),
    });
    expect(admitted.status).toBe(202);
  }
}, 60_000);

afterAll(async () => {
  await worker?.stop();
  await rehearsal.close();
});

describe("journey-verify rehearsal", () => {
  it("stops with blockers, starting nothing, when the reviewer is set up for another journey", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const startReviewer = vi.fn(async () => "never");

    const outcome = await journeyAcceptance(
      options(),
      dependencies({
        startReviewer,
        // As board-verify leaves it: the operator's own profile and channel.
        reviewerSettings: () => ({
          BOARD_REVIEW_CHANNEL: "review-acceptance",
          BOARD_TRUSTED_PRODUCER: "vercel:user:operator+acceptance-bridge",
        }),
      }),
    );

    expect(outcome).toBe("BLOCKED");
    expect(startReviewer).not.toHaveBeenCalled();
    expect(rehearsal.github.reviews("acme/web", GENERAL.number)).toEqual([]);
  });

  it("runs the whole journey, judges each seeded PR, and stays blocked as a rehearsal", async () => {
    const evidenceDir = mkdtempSync(join(tmpdir(), "journey-evidence-"));
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line) => lines.push(String(line)));

    const outcome = await journeyAcceptance(options({ evidenceDir }), dependencies());

    const evidence = JSON.parse(readFileSync(join(evidenceDir, "journey-acceptance.json"), "utf8"));
    expect(evidence.checks.filter((check: { status: string }) => check.status !== "PASS")).toEqual(
      [],
    );
    expect(evidence.checks.map((check: { name: string }) => check.name)).toEqual(
      expect.arrayContaining([
        "intake through the deployed bridge (bridge-verify) passed",
        `PR ${GENERAL.number}: publication (publication-verify) passed`,
        `PR ${SPEC.number}: publication (publication-verify) passed`,
        `PR ${INCOMPLETE.number}: the review that could not finish is a failed task with INCOMPLETE evidence`,
        `PR ${INCOMPLETE.number}: a failed review task is never published`,
        "the self-hosted runtime is only the proxy and the reviewer: no coordinator, task database or tunnel",
      ]),
    );
    const names = evidence.checks.map((check: { name: string }) => check.name).join("\n");
    expect(names).toContain("no accessible spec makes a disclosed general review");
    expect(names).toContain("the seeded Standards and Spec defects are blocking findings");
    expect(names).toContain("task → attempt → local sessions → report → GitHub review trace");
    expect(outcome).toBe("BLOCKED");
    expect(evidence).toMatchObject({ kind: "rehearsal", outcome: "BLOCKED" });
    expect(evidence.note).toContain("Not deployed acceptance");
    expect(evidence.config).toMatchObject({ model: "local-proxy/gpt-rehearsal" });
    expect(evidence.blockers).toEqual([
      "rehearsal against local doubles: not deployed acceptance, whatever its checks say",
      "repository access through the deployed bridge not checked (--repository-access)",
      "unauthorized manual requester not checked (--manual --read-only-caller LOGIN)",
      "fork PR checkout not checked (--fork-pr N)",
      expect.stringContaining("Headless provider credential refresh"),
    ]);
    expect(evidence.traces).toContainEqual(
      expect.objectContaining({
        pr: SPEC.number,
        verdict: "FAIL",
        sessions: [expect.stringMatching(/^ses_review-/)],
        review: expect.objectContaining({ id: expect.any(Number) }),
      }),
    );
    expect(evidence.faultInjection.length).toBeGreaterThan(0);
    expect(rehearsal.github.reviews("acme/web", INCOMPLETE.number)).toEqual([]);
    expect(rehearsal.github.reviews("acme/web", SPEC.number)).toHaveLength(1);
    const text = JSON.stringify(evidence);
    expect(text).not.toContain(WEBHOOK_SECRET);
    expect(text).not.toContain("operator-read-token-not-a-real-one");
    expect(lines.at(-1)).toContain("Journey: BLOCKED");
  }, 120_000);

  it("lists a companion run without passing evidence as a blocker", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const missing = COMPANION_RUNS[3]?.evidence;

    const outcome = await journeyAcceptance(
      options({ kind: "deployed" }),
      dependencies({
        // Intake would not start: this checks only the prerequisites the run lists.
        reviewerRunning: () => true,
        readEvidence: (path) =>
          path === missing ? null : { checks: [{ name: "recorded", status: "PASS" }] },
      }),
    );

    expect(outcome).toBe("BLOCKED");
    const blocked = vi.mocked(console.log).mock.calls.map(([line]) => String(line));
    expect(blocked).toContainEqual(expect.stringContaining(`no recorded run at ${missing}`));
    expect(blocked).toContainEqual(
      expect.stringContaining("is not an https deployment; a local run is a rehearsal"),
    );
    expect(blocked).toContainEqual(expect.stringContaining("the Docker reviewer is running"));
  });
});
