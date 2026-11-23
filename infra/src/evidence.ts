import { spawnSync } from "node:child_process";
import { join } from "node:path";
import type { DockerContext } from "./docker.ts";

/** Session reference as the reviewer's evidence store reports it (`evidence-cli.ts list`). */
export interface SessionReference {
  sessionId: string;
  attempt: string | null;
  startedAt: string;
  lastActivityAt: string;
  turns: number;
  openTurns: number;
  outcome: string | null;
  models: string[];
  calls: number;
  failures: {
    type: string;
    category: string;
    name: string;
    message: string;
    statusCode?: number;
  }[];
}

export interface EvidenceEvent {
  at: string;
  type: string;
  sessionId: string;
  turnId?: string;
  data?: Record<string, unknown>;
}

export interface PruneReport {
  retentionDays: number;
  removed: string[];
  kept: number;
}

/**
 * Runs the reviewer's evidence command inside its container, where the evidence volume is
 * mounted. Output is JSON that the reviewer already redacted.
 */
export function reviewerEvidence<T>(ctx: DockerContext, args: string[]): T {
  const result = spawnSync(
    "docker",
    [
      "compose",
      "-f",
      join(ctx.root, "compose.yaml"),
      "exec",
      "-T",
      "reviewer",
      "node",
      "src/evidence-cli.ts",
      ...args,
    ],
    { cwd: ctx.root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  );
  if (result.error) throw result.error;
  let output: unknown;
  try {
    output = JSON.parse(result.stdout);
  } catch {
    throw new Error(
      `Evidence command failed (exit ${result.status}); is the reviewer running? ${result.stderr.trim()}`,
    );
  }
  if (output && typeof output === "object" && "error" in output) {
    throw new Error(String((output as { error: unknown }).error));
  }
  return output as T;
}

export const listSessions = (ctx: DockerContext) =>
  reviewerEvidence<SessionReference[]>(ctx, ["list"]);

export const showSession = (ctx: DockerContext, reference: string) =>
  reviewerEvidence<{ session: SessionReference; events: EvidenceEvent[] }>(ctx, [
    "show",
    reference,
  ]);

export const applyRetention = (ctx: DockerContext) => reviewerEvidence<PruneReport>(ctx, ["prune"]);

/** One-line operator view of a session reference. */
export function describeSession(session: SessionReference): string {
  const failures = session.failures.map((failure) => failure.category).join(",") || "-";
  return [
    session.sessionId,
    `attempt=${session.attempt ?? "-"}`,
    `outcome=${session.outcome ?? (session.openTurns > 0 ? "active" : "-")}`,
    `turns=${session.turns}`,
    `calls=${session.calls}`,
    `models=${session.models.join(",") || "-"}`,
    `failures=${failures}`,
    `last=${session.lastActivityAt}`,
  ].join("  ");
}

/** One-line operator view of an evidence event. */
export function describeEvent(event: EvidenceEvent): string {
  const data = event.data ?? {};
  const failure = data.failure as { category?: string; message?: string } | undefined;
  const detail = failure
    ? `${failure.category}: ${failure.message}`
    : JSON.stringify(data).slice(0, 160);
  return `${event.at}  ${event.type.padEnd(18)} ${event.turnId ?? ""}  ${detail}`;
}
