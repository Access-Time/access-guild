import { spawnSync } from "node:child_process";
import { compose, type DockerContext, REVIEWER_IMAGE, volumeExists } from "./docker.ts";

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
  /** Removed sessions that still had an unsettled turn (abandoned, e.g. by a crash). */
  abandoned: string[];
  kept: number;
}

export interface SessionEvidence {
  session: SessionReference;
  events: EvidenceEvent[];
}

const EVIDENCE_MOUNT = "/var/lib/reviewer/evidence";

/** The Compose-managed evidence volume's real name, as Compose resolves it. */
function evidenceVolume(ctx: DockerContext): string {
  const config = JSON.parse(compose(ctx, ["config", "--format", "json"])) as {
    volumes?: Record<string, { name?: string }>;
  };
  const name = config.volumes?.["reviewer-evidence"]?.name;
  if (!name) throw new Error("compose.yaml declares no reviewer-evidence volume.");
  return name;
}

/**
 * Runs the reviewer's evidence command in a one-off container from the reviewer image,
 * attached only to the evidence volume: no network, no secrets, read-only root filesystem,
 * and a read-only volume unless the command prunes. It works whether the reviewer service
 * is running, stopped or failing to start. Output is JSON the reviewer already redacted.
 */
function reviewerEvidence(
  ctx: DockerContext,
  args: string[],
  options: { write?: boolean; retentionDays?: string } = {},
): unknown {
  const volume = evidenceVolume(ctx);
  // Never create the volume here: Compose owns it. No volume yet means no evidence yet.
  if (!volumeExists(volume)) return undefined;
  const result = spawnSync(
    "docker",
    [
      "run",
      "--rm",
      "--network=none",
      "--read-only",
      "--cap-drop=ALL",
      "--security-opt=no-new-privileges:true",
      "--no-healthcheck",
      "--user=node",
      "--entrypoint=node",
      `--env=EVIDENCE_DIR=${EVIDENCE_MOUNT}`,
      ...(options.retentionDays
        ? [`--env=DIAGNOSTIC_RETENTION_DAYS=${options.retentionDays}`]
        : []),
      `--volume=${volume}:${EVIDENCE_MOUNT}${options.write ? "" : ":ro"}`,
      REVIEWER_IMAGE,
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
      `Evidence command failed (exit ${result.status}); is the reviewer image built (\`pnpm factory up\`)? ${result.stderr.trim()}`,
    );
  }
  if (isRecord(output) && "error" in output) throw new Error(String(output.error));
  return output;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** Boundary check on the reviewer's evidence output before the CLI trusts its shape. */
function isSessionReference(value: unknown): value is SessionReference {
  return (
    isRecord(value) &&
    typeof value.sessionId === "string" &&
    (value.attempt === null || typeof value.attempt === "string") &&
    typeof value.lastActivityAt === "string" &&
    typeof value.openTurns === "number" &&
    Array.isArray(value.models) &&
    Array.isArray(value.failures)
  );
}

function unexpected(command: string): Error {
  return new Error(`Evidence command "${command}" returned an unexpected result.`);
}

export function listSessions(ctx: DockerContext): SessionReference[] {
  const output = reviewerEvidence(ctx, ["list"]) ?? [];
  if (!Array.isArray(output) || !output.every(isSessionReference)) throw unexpected("list");
  return output;
}

/** Every session matching a session id or linked to a review-attempt reference. */
export function showSessions(ctx: DockerContext, reference: string): SessionEvidence[] {
  const output = reviewerEvidence(ctx, ["show", reference]);
  if (output === undefined) throw new Error(`No evidence for session or attempt "${reference}".`);
  if (
    !Array.isArray(output) ||
    !output.every(
      (entry) =>
        isRecord(entry) && isSessionReference(entry.session) && Array.isArray(entry.events),
    )
  ) {
    throw unexpected("show");
  }
  return output as SessionEvidence[];
}

export function applyRetention(ctx: DockerContext, retentionDays: string): PruneReport {
  const output = reviewerEvidence(ctx, ["prune"], { write: true, retentionDays }) ?? {
    retentionDays: Number(retentionDays),
    removed: [],
    abandoned: [],
    kept: 0,
  };
  if (
    !isRecord(output) ||
    typeof output.retentionDays !== "number" ||
    !Array.isArray(output.removed) ||
    !Array.isArray(output.abandoned) ||
    typeof output.kept !== "number"
  ) {
    throw unexpected("prune");
  }
  return output as unknown as PruneReport;
}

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
