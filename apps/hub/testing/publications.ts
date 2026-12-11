import type { TaskKind } from "@access-guild/contracts/agent-roles";
import type { ReviewReport } from "@access-guild/contracts/review-report";
import type { TaskRequest } from "@access-guild/contracts/task-request";
import { vi } from "vitest";
import { api } from "../convex/_generated/api.js";
import type { Id } from "../convex/_generated/dataModel.js";
import { heldTask, storedTask } from "./board.ts";
import type { GitHubDouble, PullRequestFixture } from "./github-double.ts";
import type { HubTest } from "./hub.ts";
import {
  failingReviewReport,
  type ReportBound,
  storeReport,
  walkthroughReport,
} from "./reports.ts";
import { taskRequest } from "./tasks.ts";

export const INSTALLATION = 3;
export const REPOSITORY_ID = 1;
export const REPOSITORY = "acme/web";
export const PR = 12;
export const HEAD = "a".repeat(40);
export const NEW_HEAD = "c".repeat(40);
export const BASE = "b".repeat(40);
export const APP_LOGIN = "access-guild-review[bot]";

export const PATCH = [
  "@@ -40,3 +40,6 @@ def refund(amount):",
  "     charge = find_charge()",
  "-    validate(amount)",
  "+    if amount < 0:",
  "+        raise ValueError(amount)",
  "+    reverse(charge, amount)",
  "     return charge",
  "@@ -90,2 +93,3 @@ def audit():",
  "     log()",
  "+    flush()",
  "     return",
].join("\n");

export function addReviewedPullRequest(
  github: GitHubDouble,
  change: Partial<PullRequestFixture> = {},
): void {
  github.addPullRequest({
    owner: "acme",
    repo: "web",
    repositoryId: REPOSITORY_ID,
    number: PR,
    headSha: HEAD,
    baseSha: BASE,
    files: [
      { filename: "src/payments.py", patch: PATCH },
      { filename: "assets/logo.png", status: "modified" },
    ],
    ...change,
  });
  github.install(INSTALLATION, [REPOSITORY_ID], {
    metadata: "read",
    pull_requests: "write",
    contents: "read",
  });
}

export function pullRequestTask(kind: TaskKind, head = HEAD): TaskRequest {
  return taskRequest({ kind, head, number: PR });
}

export type CompletedTask = {
  taskId: Id<"tasks">;
  attemptId: string;
  sha256: string;
  marker: string;
};

export type CompletedOptions = {
  head?: string;
  retry?: number;
  manual?: { commentId: number; sender: string };
  report?: (bound: ReportBound) => unknown;
};

export async function completedTask(
  t: HubTest,
  kind: TaskKind,
  options: CompletedOptions = {},
): Promise<CompletedTask> {
  const request = pullRequestTask(kind, options.head);
  if (options.retry !== undefined) request.requestId += `:retry-${options.retry}`;
  if (options.manual !== undefined) {
    request.trigger = { kind: "manual", ...options.manual };
    request.requestId = request.requestId.replace(
      ":automatic",
      `:manual:${options.manual.commentId}`,
    );
  }
  const held = await heldTask(t, {
    kind,
    request,
    key: request.requestId,
    ...(options.retry === undefined ? {} : { retry: options.retry }),
  });
  const { attemptId } = await t.mutation(api.board.startAttempt, {
    machineKey: held.machineKey,
    taskId: held.taskId,
    epoch: held.epoch,
  });
  const bound = {
    taskId: held.taskId,
    attemptId,
    request: (await storedTask(t, held.taskId)).request,
  };
  const report =
    options.report?.(bound) ??
    (kind === "review" ? failingReviewReport(bound) : walkthroughReport(bound));
  const stored = await storeReport(t, report);
  await t.action(api.board.complete, {
    machineKey: held.machineKey,
    taskId: held.taskId,
    epoch: held.epoch,
    attemptId,
    storageId: stored.storageId,
    sha256: stored.sha256,
    summary: kind === "review" ? reviewSummary(report as ReviewReport) : { kind: "explain" },
  });
  return {
    taskId: held.taskId,
    attemptId,
    sha256: stored.sha256,
    marker:
      kind === "review"
        ? `access-guild:review-publication task=${held.taskId} attempt=${attemptId} report=${stored.sha256}`
        : `access-guild:pr-walkthrough repository=${REPOSITORY} pr=${PR}`,
  };
}

function reviewSummary(report: ReviewReport) {
  const counts = new Map<string, number>();
  for (const { severity } of report.findings) counts.set(severity, (counts.get(severity) ?? 0) + 1);
  return {
    kind: "review" as const,
    verdict: report.verdict,
    confidence: report.confidence.score,
    findings: [...counts].map(([severity, count]) => ({ severity, count })),
  };
}

export function runDue(t: HubTest): Promise<void> {
  return passTime(t, 1_000);
}

export async function passTime(t: HubTest, ms: number): Promise<void> {
  vi.advanceTimersByTime(ms);
  await t.finishInProgressScheduledFunctions();
}

export function deliveryRows(t: HubTest, taskId: Id<"tasks">) {
  return t.run(async (ctx) => {
    const rows = await ctx.db
      .query("publications")
      .withIndex("by_task_epoch_attempt", (q) => q.eq("task", taskId))
      .collect();
    return rows.map(({ epoch, attempt, status, at, endedAt }) => ({
      epoch,
      attempt,
      status,
      ended: endedAt !== undefined && endedAt >= at,
    }));
  });
}

export function captureLogs(): Record<string, unknown>[] {
  const logs: Record<string, unknown>[] = [];
  vi.spyOn(console, "info").mockImplementation((line: unknown) => {
    logs.push(JSON.parse(String(line)));
  });
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  return logs;
}

export function changeTask(
  t: HubTest,
  taskId: Id<"tasks">,
  change: { supersededBy?: { version: string }; sha256?: string },
): Promise<void> {
  return t.run(async (ctx) => {
    const task = await ctx.db.get(taskId);
    if (task === null) throw new Error(`no task ${taskId}`);
    if (change.supersededBy !== undefined) {
      await ctx.db.patch(taskId, { supersededBy: change.supersededBy });
    }
    if (change.sha256 !== undefined && task.result !== undefined) {
      await ctx.db.patch(taskId, { result: { ...task.result, sha256: change.sha256 } });
    }
  });
}
