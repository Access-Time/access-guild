import { readCredential } from "./credentials.ts";

/** One settled Eve turn of a fresh session. */
export interface EveTurn {
  sessionId: string;
  /** `completed`, `failed` or `cancelled`; null when the stream ended unsettled. */
  outcome: string | null;
  reply: string;
  /** Why a failed turn failed, as Eve reported it: `auth` needs a provider login. */
  failure: { code: string; category: "auth" | "inference" } | null;
}

/**
 * Starts a fresh Eve session with one message, tagged with a review attempt, and awaits its turn.
 * `started` hears the session's ID as soon as Eve created it.
 */
export type EveSessions = (
  message: string,
  attempt: string,
  signal: AbortSignal,
  started?: (sessionId: string) => void,
) => Promise<EveTurn>;

/** The reviewer's own Eve API refused, or cannot be given, the operator key: bootstrap fixes it. */
export class EveConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EveConfigError";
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

/**
 * Review sessions through the reviewer's own Eve HTTP API, the same authenticated route operators
 * use: every call creates a new session, so an attempt never inherits another conversation. The
 * attempt reference becomes the session title, which diagnostic evidence records.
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
  return async (message, attempt, signal, started) => {
    const created = await fetch(`${config.baseUrl}/eve/v1/session`, {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ message, clientContext: { attempt } }),
      signal,
    });
    if (created.status === 401 || created.status === 403) {
      throw new EveConfigError(
        `Reviewer operator key was refused by the reviewer's Eve API (HTTP ${created.status}); rerun \`pnpm factory bootstrap\``,
      );
    }
    if (!created.ok) throw new Error(`Eve session creation failed: HTTP ${created.status}`);
    const { sessionId } = (await created.json()) as { sessionId: string };
    started?.(sessionId);
    const stream = await fetch(`${config.baseUrl}/eve/v1/session/${sessionId}/stream`, {
      headers: headers(),
      signal,
    });
    if (!stream.ok || !stream.body) {
      throw new Error(`Eve session ${sessionId} stream failed: HTTP ${stream.status}`);
    }
    const turn: EveTurn = { sessionId, outcome: null, reply: "", failure: null };
    const replies: string[] = [];
    const decoder = new TextDecoder();
    let buffer = "";
    for await (const chunk of stream.body) {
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
  };
}
