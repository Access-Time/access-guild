import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

/** One sanitized Eve lifecycle event, as kept in local diagnostic evidence. */
export interface EvidenceEvent {
  at: string;
  type: string;
  sessionId: string;
  turnId?: string;
  data?: Record<string, unknown>;
}

export type EvidenceInput = Omit<EvidenceEvent, "at">;

/** Where a failure came from, so auth/config problems stand apart from inference or storage. */
export type FailureCategory = "auth" | "config" | "inference" | "tool" | "persistence";

export interface FailureSummary {
  type: string;
  category: FailureCategory;
  name: string;
  message: string;
  statusCode?: number;
}

/** What an operator needs to trace a session and decide whether its evidence is still needed. */
export interface SessionReference {
  sessionId: string;
  /** Review-attempt reference supplied by the caller that started the session, if any. */
  attempt: string | null;
  startedAt: string;
  lastActivityAt: string;
  turns: number;
  openTurns: number;
  /** Outcome of the latest settled turn, or of the session once it ended. */
  outcome: string | null;
  models: string[];
  calls: number;
  failures: FailureSummary[];
}

export interface PruneOptions {
  now: Date;
  retentionDays: number;
}

export interface PruneResult {
  removed: string[];
  /** Removed sessions that still had an unsettled turn, e.g. one interrupted by a crash. */
  abandoned: string[];
  kept: number;
}

/** Evidence could not be stored. Never carries event content, only the storage error code. */
export class EvidencePersistenceError extends Error {
  readonly category: FailureCategory = "persistence";

  constructor(code: string) {
    super(`Diagnostic evidence could not be written (${code}); check the evidence volume.`);
    this.name = "EvidencePersistenceError";
  }
}

/** Upper bound for one stored event; larger data keeps only a redacted preview. */
const MAX_EVENT_CHARS = 64 * 1024;
const PREVIEW_CHARS = 32 * 1024;

const DAY_MS = 24 * 60 * 60 * 1000;

/** Default local diagnostic retention. Board and provider retention are separate policies. */
export const DEFAULT_RETENTION_DAYS = 30;

/** Parses the `DIAGNOSTIC_RETENTION_DAYS` setting; unset means the 30-day default. */
export function retentionDays(value: string | undefined): number {
  if (value === undefined || value.trim() === "") return DEFAULT_RETENTION_DAYS;
  if (!/^[1-9]\d*$/.test(value.trim())) {
    throw new Error(
      `DIAGNOSTIC_RETENTION_DAYS must be a positive whole number of days (got "${value}").`,
    );
  }
  return Number(value);
}

export interface EvidenceStoreOptions {
  root: string;
  now?: () => Date;
  /** Runtime secret values by label, read at write time so rotation needs no restart. */
  secrets?: () => Record<string, string>;
}

const SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/;
const EVIDENCE_FILE = /^([A-Za-z0-9_-]{1,128})\.ndjson$/;

/**
 * Durable local diagnostic evidence: one append-only NDJSON file per Eve session under
 * `<root>/sessions`. It lives on its own volume, separate from Eve's workflow storage.
 */
export class EvidenceStore {
  private readonly dir: string;
  private readonly now: () => Date;
  private readonly secrets: () => Record<string, string>;

  constructor(options: EvidenceStoreOptions) {
    this.dir = join(options.root, "sessions");
    this.now = options.now ?? (() => new Date());
    this.secrets = options.secrets ?? (() => ({}));
  }

  private file(sessionId: string): string {
    if (!SESSION_ID.test(sessionId)) throw new Error("Invalid session id for evidence.");
    return join(this.dir, `${sessionId}.ndjson`);
  }

  record(input: EvidenceInput): void {
    const event: EvidenceEvent = { at: this.now().toISOString(), ...input };
    const file = this.file(input.sessionId);
    const secrets = this.secrets();
    let line = redact(JSON.stringify(event), secrets);
    if (line.length > MAX_EVENT_CHARS) {
      const data = redact(JSON.stringify(event.data ?? {}), secrets);
      const bounded = {
        truncated: true,
        bytes: Buffer.byteLength(data),
        preview: data.slice(0, PREVIEW_CHARS),
      };
      line = redact(JSON.stringify({ ...event, data: bounded }), secrets);
    }
    try {
      mkdirSync(this.dir, { recursive: true });
      appendFileSync(file, `${line}\n`);
    } catch (error) {
      throw new EvidencePersistenceError((error as NodeJS.ErrnoException).code ?? "unknown");
    }
  }

  events(sessionId: string): EvidenceEvent[] {
    const file = this.file(sessionId);
    if (!existsSync(file)) return [];
    return readFileSync(file, "utf8")
      .split("\n")
      .flatMap((line) => parseEvent(line));
  }

  sessions(): SessionReference[] {
    if (!existsSync(this.dir)) return [];
    return readdirSync(this.dir)
      .map((name) => EVIDENCE_FILE.exec(name)?.[1])
      .filter((id): id is string => id !== undefined)
      .map((id) => summarize(id, this.events(id)))
      .sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  }

  /** Removes one session's evidence, e.g. test-scoped evidence after an acceptance run. */
  remove(sessionId: string): boolean {
    const file = this.file(sessionId);
    if (!existsSync(file)) return false;
    rmSync(file);
    return true;
  }

  /**
   * Applies local diagnostic retention: removes evidence of sessions whose last recorded
   * activity is older than the retention period. Active sessions keep recording activity, so
   * they are always within it; an unsettled session that has been silent that long was
   * abandoned (a turn interrupted by a crash never settles) and expires like a settled one.
   * Only session evidence files are touched.
   */
  prune(options: PruneOptions): PruneResult {
    const cutoff = options.now.getTime() - options.retentionDays * DAY_MS;
    const result: PruneResult = { removed: [], abandoned: [], kept: 0 };
    for (const session of this.sessions()) {
      if (Date.parse(session.lastActivityAt) < cutoff) {
        this.remove(session.sessionId);
        result.removed.push(session.sessionId);
        if (session.openTurns > 0) result.abandoned.push(session.sessionId);
      } else {
        result.kept += 1;
      }
    }
    return result;
  }

  /**
   * Sessions matching a session id, or every session linked to a review-attempt reference
   * (a review attempt can span several sessions), oldest first.
   */
  find(reference: string): SessionReference[] {
    return this.sessions().filter(
      (session) => session.sessionId === reference || session.attempt === reference,
    );
  }
}

/** One stored line; a line cut off by a crash mid-write is skipped rather than fatal. */
function parseEvent(line: string): EvidenceEvent[] {
  if (line.trim() === "") return [];
  try {
    return [JSON.parse(line) as EvidenceEvent];
  } catch {
    return [];
  }
}

/** Replaces every occurrence of a secret value, raw or JSON-escaped, with its label. */
function redact(json: string, secrets: Record<string, string>): string {
  let result = json;
  for (const [label, value] of Object.entries(secrets)) {
    if (value.length === 0) continue;
    for (const form of new Set([value, JSON.stringify(value).slice(1, -1)])) {
      result = result.replaceAll(form, `[redacted: ${label}]`);
    }
  }
  return result;
}

function summarize(sessionId: string, events: EvidenceEvent[]): SessionReference {
  const reference: SessionReference = {
    sessionId,
    attempt: null,
    startedAt: events[0]?.at ?? "",
    lastActivityAt: events.at(-1)?.at ?? "",
    turns: 0,
    openTurns: 0,
    outcome: null,
    models: [],
    calls: 0,
    failures: [],
  };
  const open = new Set<string>();
  for (const event of events) {
    const data = event.data ?? {};
    if (event.type === "session.started" && typeof data.attempt === "string") {
      reference.attempt = data.attempt;
    }
    if (event.type === "turn.started" && event.turnId) {
      reference.turns += 1;
      open.add(event.turnId);
    }
    if (event.type === "turn.settled" && event.turnId) open.delete(event.turnId);
    if (event.type === "turn.settled" || event.type === "session.ended") {
      reference.outcome = typeof data.outcome === "string" ? data.outcome : null;
    }
    if (event.type === "session.ended") open.clear();
    if (event.type === "model.started" && typeof data.modelId === "string") {
      if (!reference.models.includes(data.modelId)) reference.models.push(data.modelId);
    }
    if (event.type === "call.requested") reference.calls += 1;
    const failure = data.failure as Omit<FailureSummary, "type"> | undefined;
    // The same error surfaces at each level (call, run, turn, session); keep the first,
    // most specific report of each message.
    if (failure && !reference.failures.some((known) => known.message === failure.message)) {
      reference.failures.push({ type: event.type, ...failure });
    }
  }
  reference.openTurns = open.size;
  return reference;
}
