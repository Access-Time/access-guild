import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { delivery, pullRequestEvent } from "@access-guild/github/deliveries";
import { PUBLICATION_RECOVERY_CRON } from "@access-guild/github/publication-recovery-schedule";
import {
  BRIDGE_PRINCIPAL,
  CRON_SECRET,
  REVIEWER_ACTOR,
  type Rehearsal,
  reviewerCompletes,
  startRehearsal,
} from "@access-guild/github/rehearsal";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { publicationAcceptance } from "./publication-acceptance.ts";

/**
 * Rehearses `pnpm factory publication-verify --recovery` against the built bridge functions
 * with the publication watcher paused, the GitHub double and a reviewer stand-in. Vercel's
 * scheduler is stood in for by invoking the built recovery function as Vercel Cron does while the
 * check waits. It proves the check, never that Vercel's hosted cron fires.
 */
const PR = {
  owner: "acme",
  repo: "web",
  repositoryId: 1001,
  number: 22,
  headSha: "9".repeat(40),
  baseSha: "8".repeat(40),
  files: [{ filename: "src/app.ts", patch: "@@ -1,1 +1,3 @@\n line\n+added\n+more" }],
};

let rehearsal: Rehearsal;
let origin: string;

beforeAll(async () => {
  rehearsal = await startRehearsal();
  // As the operator sets it on the bridge before redeploying: the Board function registers no
  // watcher, so the completion below wakes nothing.
  process.env.BOARD_PUBLICATION_WATCHER = "paused";
  rehearsal.github.install(77, [PR.repositoryId], { metadata: "read", pull_requests: "write" });
  rehearsal.github.addPullRequest(PR);
  origin = new URL(rehearsal.webhookUrl).origin;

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

describe("publication-verify --recovery rehearsal", () => {
  it("passes when only a scheduled recovery run publishes the missed completion", async () => {
    const evidenceDir = mkdtempSync(join(tmpdir(), "publication-recovery-evidence-"));
    vi.spyOn(console, "log").mockImplementation(() => {});
    let scheduledRuns = 0;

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
        evidenceDir,
        recovery: { cronSecret: CRON_SECRET, scheduleWaitSeconds: 30 },
      },
      {
        board: rehearsal.team,
        registeredWatchers: async () => [],
        deployedCrons: async () => [
          { path: "/api/github/reconcile", schedule: "*/5 * * * *" },
          { ...PUBLICATION_RECOVERY_CRON },
        ],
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
        // The scheduler's stand-in: while the check waits, Vercel Cron would invoke the route.
        sleep: async () => {
          scheduledRuns++;
          await fetch(rehearsal.publicationRecoveryUrl, {
            headers: {
              "user-agent": "vercel-cron/1.0",
              "x-vercel-cron-schedule": PUBLICATION_RECOVERY_CRON.schedule,
              authorization: `Bearer ${CRON_SECRET}`,
            },
          });
        },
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
        "publication watcher is paused: no wake-up reaches the bridge, only the schedule",
        "deployment registered the publication recovery cron",
        "publication recovery refuses runs without the deployment's CRON_SECRET",
        "a scheduled publication recovery run delivered the missed completion",
        "an operator recovery run finds the task already published, posting nothing more",
      ]),
    );
    expect(passed).toBe(true);
    expect(scheduledRuns).toBeGreaterThan(0);
    expect(rehearsal.github.reviews("acme/web", PR.number)).toHaveLength(1);
    expect(JSON.stringify(evidence)).not.toContain(CRON_SECRET);
  }, 60_000);
});
