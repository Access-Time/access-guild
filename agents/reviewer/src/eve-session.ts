import { readCredential } from "./credentials.ts";

/** One settled Eve turn of a fresh session. */
export interface EveTurn {
  sessionId: string;
  /** `completed`, `failed` or `cancelled`; null when the stream ended unsettled. */
  outcome: string | null;
  reply: string;
}

/** Starts a fresh Eve session with one message, tagged with a review attempt, and awaits its turn. */
export type EveSessions = (
  message: string,
  attempt: string,
  signal: AbortSignal,
) => Promise<EveTurn>;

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
  const headers = () => ({
    "content-type": "application/json",
    authorization: `Bearer ${readCredential(config.keyFile, "Reviewer operator key")}`,
  });
  return async (message, attempt, signal) => {
    const created = await fetch(`${config.baseUrl}/eve/v1/session`, {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ message, clientContext: { attempt } }),
      signal,
    });
    if (!created.ok) throw new Error(`Eve session creation failed: HTTP ${created.status}`);
    const { sessionId } = (await created.json()) as { sessionId: string };
    const stream = await fetch(`${config.baseUrl}/eve/v1/session/${sessionId}/stream`, {
      headers: headers(),
      signal,
    });
    if (!stream.ok || !stream.body) {
      throw new Error(`Eve session ${sessionId} stream failed: HTTP ${stream.status}`);
    }
    const turn: EveTurn = { sessionId, outcome: null, reply: "" };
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
          if (type === "turn.settled") turn.outcome = String(data.outcome);
        }
        // Returning releases and cancels the live stream.
        if (turn.outcome !== null) return { ...turn, reply: replies.join("\n").trim() };
      }
    }
    return { ...turn, reply: replies.join("\n").trim() };
  };
}
