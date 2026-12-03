import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { delivery, pullRequestEvent } from "@access-guild/github/deliveries";
import {
  BRIDGE_PRINCIPAL,
  REVIEWER_ACTOR,
  type Rehearsal,
  reviewerCompletes,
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
  await reviewerCompletes(rehearsal, taskId);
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
        "GitHub has the recorded review as COMMENTED (verdict FAIL) on the reviewed commit",
        "the App's PR reaction is the verdict's, with no 👀 left from the claim",
        "every inline comment sits on a location the report gave; the rest stay in the summary",
        "a forged completion and a forged wake-up publish nothing and record nothing",
        "publisher recorded a published publication record on Board",
        "publication record names the accepted attempt, report and reviewed head",
        "no credential appears in the review or the publication record",
      ]),
    );
    expect(JSON.stringify(evidence.checks)).not.toMatch(/receipt/i);
    expect(passed).toBe(true);
    expect(JSON.stringify(evidence)).not.toContain("operator-read-token-not-a-real-one");
  }, 30_000);
});
