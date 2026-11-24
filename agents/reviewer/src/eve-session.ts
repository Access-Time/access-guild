import { readCredential } from "./credentials.ts";

/** One settled Eve turn of a session. */
export interface EveTurn {
  sessionId: string;
  /** `completed`, `failed` or `cancelled`; null when the stream ended unsettled. */
  outcome: string | null;
  reply: string;
  /** Why a failed turn failed, as Eve reported it: `auth` needs a provider login. */
  failure: { code: string; category: "auth" | "inference" } | null;
}

/** Review sessions on the reviewer's own Eve API. */
export interface EveSessions {
  /**
   * Starts a fresh session with one message, tagged with a review attempt, and awaits its turn.
   * `started` hears the session's ID as soon as Eve created it.
   */
  start(
    message: string,
    attempt: string,
    signal: AbortSignal,
    started?: (sessionId: string) => void,
  ): Promise<EveTurn>;
  /**
   * Reattaches to a session an interrupted attempt started and awaits its first turn: the settled
   * turn when Eve already finished it (Eve resumes interrupted runs itself after a restart), or
   * the running one until it settles. Starts no new turn. Throws {@link EveSessionUnavailable}
   * when Eve no longer has the session or cannot continue it.
   */
  resume(sessionId: string, signal: AbortSignal): Promise<EveTurn>;
  /** Cancels the session's running turn, so obsolete work stops spending inference. */
  cancel(sessionId: string): Promise<void>;
}

/** The reviewer's own Eve API refused, or cannot be given, the operator key: bootstrap fixes it. */
export class EveConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EveConfigError";
  }
}

/** Eve no longer has a session, or it was stranded by an Eve upgrade or expired. */
export class EveSessionUnavailable extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EveSessionUnavailable";
  }
}

/** Provider login failures as Eve reports them; matched, never echoed. */
const AUTH_FAILURE = /\b40[13]\b|unauthori[sz]ed|forbidden|invalid api key|authenticat/i;

export interface EveSessionsConfig {
  /** The reviewer's own Eve API, on loopback inside the container. */
  baseUrl: string;
  /** The operator key file; Eve's channel admits only that bearer key. */
  keyFile: string;
}

interface Fact {
  type: string;
  data: Record<string, unknown>;
}

const refused = (status: number) =>
  new EveConfigError(
    `Reviewer operator key was refused by the reviewer's Eve API (HTTP ${status}); rerun \`pnpm factory bootstrap\``,
  );

/** Reads a session's NDJSON stream up to its first settled turn. */
async function firstTurn(sessionId: string, stream: Response): Promise<EveTurn> {
  const turn: EveTurn = { sessionId, outcome: null, reply: "", failure: null };
  const replies: string[] = [];
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of stream.body ?? []) {
    buffer += decoder.decode(chunk, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      if (!line.trim()) continue;
      const record = JSON.parse(line) as { facts?: Fact[] };
      for (const { type, data } of record.facts ?? []) {
        if (type === "content.completed" && data.kind === "text" && data.phase === "reply") {
          replies.push(String(data.value ?? ""));
        }
        if (type === "turn.settled") {
          turn.outcome = String(data.outcome);
          const error = data.error as { code?: unknown; message?: unknown } | undefined;
          if (error) {
            const said = `${String(error.code ?? "")} ${String(error.message ?? "")}`;
            turn.failure = {
              code: String(error.code ?? "unknown").slice(0, 100),
              category: AUTH_FAILURE.test(said) ? "auth" : "inference",
            };
          }
        }
      }
      // Returning releases and cancels the live stream.
      if (turn.outcome !== null) return { ...turn, reply: replies.join("\n").trim() };
    }
  }
  return { ...turn, reply: replies.join("\n").trim() };
}

/**
 * Review sessions through the reviewer's own Eve HTTP API, the same authenticated route operators
 * use. `start` always creates a new session, so a fresh attempt never inherits another
 * conversation; only `resume` returns to an existing one. The attempt reference becomes the
 * session title, which diagnostic evidence records.
 */
export function eveSessions(config: EveSessionsConfig): EveSessions {
  const headers = () => {
    let key: string;
    try {
      key = readCredential(config.keyFile, "Reviewer operator key");
    } catch (error) {
      throw new EveConfigError(error instanceof Error ? error.message : "Reviewer operator key");
    }
    return { "content-type": "application/json", authorization: `Bearer ${key}` };
  };
  const session = (sessionId: string) =>
    `${config.baseUrl}/eve/v1/session/${encodeURIComponent(sessionId)}`;
  return {
    async start(message, attempt, signal, started) {
      const created = await fetch(`${config.baseUrl}/eve/v1/session`, {
        method: "POST",
        headers: headers(),
        body: JSON.stringify({ message, clientContext: { attempt } }),
        signal,
      });
      if (created.status === 401 || created.status === 403) throw refused(created.status);
      if (!created.ok) throw new Error(`Eve session creation failed: HTTP ${created.status}`);
      const { sessionId } = (await created.json()) as { sessionId: string };
      started?.(sessionId);
      const stream = await fetch(`${session(sessionId)}/stream`, { headers: headers(), signal });
      if (!stream.ok || !stream.body) {
        throw new Error(`Eve session ${sessionId} stream failed: HTTP ${stream.status}`);
      }
      return firstTurn(sessionId, stream);
    },
    async resume(sessionId, signal) {
      // From the first line: the session's whole first turn, settled or still running.
      const stream = await fetch(`${session(sessionId)}/stream?startIndex=0`, {
        headers: headers(),
        signal,
      });
      if (stream.status === 401 || stream.status === 403) throw refused(stream.status);
      if ([404, 409, 410].includes(stream.status)) {
        throw new EveSessionUnavailable(
          `Eve session ${sessionId} cannot be resumed (HTTP ${stream.status})`,
        );
      }
      if (!stream.ok || !stream.body) {
        throw new Error(`Eve session ${sessionId} stream failed: HTTP ${stream.status}`);
      }
      const turn = await firstTurn(sessionId, stream);
      if (turn.outcome === null) {
        throw new EveSessionUnavailable(`Eve session ${sessionId} ended without a settled turn`);
      }
      return turn;
    },
    async cancel(sessionId) {
      await fetch(`${session(sessionId)}/cancel`, {
        method: "POST",
        headers: headers(),
        body: "{}",
        signal: AbortSignal.timeout(5_000),
      });
    },
  };
}
