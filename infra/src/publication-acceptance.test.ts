import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseReviewTaskText } from "@access-guild/contracts";
import {
  formatReviewResult,
  REVIEW_REPORT_SCHEMA,
  REVIEW_RESULT_SCHEMA,
  type ReviewReport,
} from "@access-guild/contracts/review-report";
import { delivery, pullRequestEvent } from "@access-guild/github/deliveries";
import {
  BRIDGE_PRINCIPAL,
  REVIEWER_ACTOR,
  type Rehearsal,
  startRehearsal,
} from "@access-guild/github/rehearsal";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { publicationAcceptance } from "./publication-acceptance.ts";

/**
 * Rehearses `pnpm factory publication-verify` against the built bridge functions (the Board
 * function's publication watcher running as a tail of a local Board), the GitHub double and a
 * reviewer stand-in, so the operator's hosted run is not its first run. It proves nothing about
 * Vercel's hosted wake-ups.
 */
const PR = {
  owner: "acme",
  repo: "web",
  repositoryId: 1001,
  number: 21,
  headSha: "7".repeat(40),
  baseSha: "8".repeat(40),
  files: [{ filename: "src/app.ts", patch: "@@ -1,1 +1,3 @@\n line\n+added\n+more" }],
};

let rehearsal: Rehearsal;
let origin: string;

beforeAll(async () => {
  rehearsal = await startRehearsal();
  rehearsal.github.install(77, [PR.repositoryId], { metadata: "read", pull_requests: "write" });
  rehearsal.github.addPullRequest(PR);
  origin = new URL(rehearsal.webhookUrl).origin;
  // The deployment's first Board request starts its watcher, as registration does on Vercel.
  await fetch(`${rehearsal.boardRouteUrl}/watchers`, { method: "POST" });

  const sent = delivery(pullRequestEvent(PR));
  const admitted = await fetch(rehearsal.webhookUrl, {
    method: "POST",
    headers: sent.headers,
    body: await sent.text(),
  });
  const { taskId } = (await admitted.json()) as { taskId: string };

  // The reviewer's accepted report and completion, as the Docker reviewer writes them.
  const reviewer = rehearsal.team.as("reviewer");
  const claim = await reviewer.tasks.claim(taskId, { lease: 300 });
  const request = parseReviewTaskText(claim.task.text);
  const report: ReviewReport = {
    schema: REVIEW_REPORT_SCHEMA,
    binding: {
      taskId,
      attemptId: `review-${taskId}-e1-a1`,
      requestId: request.requestId,
      repository: { id: request.repository.id, fullName: request.repository.fullName },
      pullRequest: { number: PR.number, headSha: PR.headSha, baseSha: PR.baseSha },
    },
    verdict: "FAIL",
    confidence: { score: 3, rationale: "One defect is visible." },
    explanation: "Adds two lines to the app.",
    coverage: { standards: "performed", spec: "unavailable" },
    findings: [
      {
        axis: "standards",
        severity: "blocking",
        title: "Unchecked input",
        detail: "The added line trusts its input.",
        location: { path: "src/app.ts", line: 2 },
        source: "AGENTS.md",
      },
      {
        axis: "standards",
        severity: "note",
        title: "Unchanged helper",
        detail: "The helper above still rounds.",
        location: { path: "src/app.ts", line: 40 },
      },
    ],
    limitations: ["Static inspection only."],
    sessions: [],
    inspection: { files: ["src/app.ts"], gaps: [] },
  };
  const bytes = new TextEncoder().encode(JSON.stringify(report));
  const file = await reviewer.upload({ data: bytes, name: "review-report.json" });
  const stored = await reviewer.reply(taskId, { text: "report", attachments: [file] });
  await claim.complete(
    formatReviewResult({
      schema: REVIEW_RESULT_SCHEMA,
      attemptId: report.binding.attemptId,
      verdict: "FAIL",
      report: {
        message: stored.id,
        attachment: file.id,
        sha256: createHash("sha256").update(bytes).digest("hex"),
      },
    }),
  );
}, 30_000);

afterAll(() => rehearsal.close());

describe("publication-verify rehearsal", () => {
  it("passes against a bridge that published the reviewer's accepted report, and writes evidence", async () => {
    const evidenceDir = mkdtempSync(join(tmpdir(), "publication-evidence-"));
    vi.spyOn(console, "log").mockImplementation(() => {});

    const passed = await publicationAcceptance(
      {
        url: origin,
        repository: "acme/web",
        pr: PR.number,
        channel: "review",
        producer: BRIDGE_PRINCIPAL,
        reviewerActor: REVIEWER_ACTOR,
        waitSeconds: 10,
        deniedWaitSeconds: 1,
        githubApiUrl: rehearsal.github.url,
        githubToken: "operator-read-token-not-a-real-one",
        evidenceDir,
      },
      {
        board: rehearsal.team,
        registeredWatchers: async () => ["github-publisher"],
        // The double serves reads only to its own installation tokens: the latest one stands in
        // for the operator's read token at GitHub.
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
      },
    );

    const evidence = JSON.parse(
      readFileSync(join(evidenceDir, "publication-acceptance.json"), "utf8"),
    );
    expect(evidence.checks.filter((check: { status: string }) => check.status !== "PASS")).toEqual(
      [],
    );
    expect(evidence.checks.map((check: { name: string }) => check.name)).toEqual(
      expect.arrayContaining([
        "GitHub has the recorded review as a COMMENT on the reviewed commit",
        "every inline comment sits on a location the report gave; the rest stay in the summary",
        "a forged completion and a forged wake-up publish nothing and record nothing",
      ]),
    );
    expect(passed).toBe(true);
    expect(JSON.stringify(evidence)).not.toContain("operator-read-token-not-a-real-one");
  }, 30_000);
});
