/** Minimal operator client for the self-hosted Eve HTTP API (`/eve/v1`). */

export interface Turn {
  sessionId: string;
  /** Review-attempt reference the session was tagged with, if any. */
  attempt?: string;
  outcome: string | null;
  reply: string;
  modelIds: string[];
  /** Sanitized failure facts (type and short message only). */
  failures: { type: string; message: string }[];
  /** Raw NDJSON records, kept as session evidence. */
  records: string[];
}

interface Fact {
  type: string;
  data: Record<string, unknown>;
}

export class EveClient {
  private readonly baseUrl: string;
  private readonly authorization: string | undefined;

  constructor(baseUrl: string, authorization: string | undefined) {
    this.baseUrl = baseUrl;
    this.authorization = authorization;
  }

  private headers(): Record<string, string> {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (this.authorization !== undefined) headers.authorization = this.authorization;
    return headers;
  }

  async health(): Promise<string | undefined> {
    try {
      const response = await fetch(`${this.baseUrl}/eve/v1/health`, {
        signal: AbortSignal.timeout(2000),
      });
      return ((await response.json()) as { status?: string }).status;
    } catch {
      return undefined;
    }
  }

  async waitReady(timeoutMs = 90_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if ((await this.health()) === "ready") return;
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    throw new Error(`Reviewer at ${this.baseUrl} was not ready within ${timeoutMs / 1000}s.`);
  }

  /** The agent's resolved definition (`/eve/v1/info`), operator callers only. */
  async info(): Promise<unknown> {
    const response = await fetch(`${this.baseUrl}/eve/v1/info`, { headers: this.headers() });
    if (!response.ok) throw new Error(`Agent info failed: HTTP ${response.status}`);
    return response.json();
  }

  /** Attempts to create a session and returns the HTTP status (used for rejection checks). */
  async createSessionStatus(message: string): Promise<number> {
    const response = await fetch(`${this.baseUrl}/eve/v1/session`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify({ message }),
    });
    await response.body?.cancel();
    return response.status;
  }

  /** Starts a session; `attempt` tags it with a review-attempt reference for tracing. */
  async startTurn(message: string, attempt?: string): Promise<string> {
    const response = await fetch(`${this.baseUrl}/eve/v1/session`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify(
        attempt === undefined ? { message } : { message, clientContext: { attempt } },
      ),
    });
    if (!response.ok) throw new Error(`Session creation failed: HTTP ${response.status}`);
    return ((await response.json()) as { sessionId: string }).sessionId;
  }

  /**
   * Replays a session's stored event stream from the start, as Eve serves it, until the
   * stream is quiet for `idleMs` (a live session's stream otherwise stays open).
   */
  async replay(sessionId: string, onRecord: (line: string) => void, idleMs = 3000): Promise<void> {
    const controller = new AbortController();
    let idle = setTimeout(() => controller.abort(), idleMs);
    try {
      const response = await fetch(`${this.baseUrl}/eve/v1/session/${sessionId}/stream`, {
        headers: this.headers(),
        signal: controller.signal,
      });
      if (!response.ok || !response.body) {
        throw new Error(`Session stream failed: HTTP ${response.status}`);
      }
      const decoder = new TextDecoder();
      let buffer = "";
      for await (const chunk of response.body) {
        clearTimeout(idle);
        idle = setTimeout(() => controller.abort(), idleMs);
        buffer += decoder.decode(chunk, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) if (line.trim()) onRecord(line.trim());
      }
    } catch (error) {
      if (!controller.signal.aborted) throw error;
    } finally {
      clearTimeout(idle);
    }
  }

  /** Reads the session event stream from the start until the first turn settles. */
  async readTurn(sessionId: string, timeoutMs = 180_000): Promise<Turn> {
    const response = await fetch(`${this.baseUrl}/eve/v1/session/${sessionId}/stream`, {
      headers: this.headers(),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok || !response.body) {
      throw new Error(`Session stream failed: HTTP ${response.status}`);
    }
    const turn: Turn = {
      sessionId,
      outcome: null,
      reply: "",
      modelIds: [],
      failures: [],
      records: [],
    };
    const replies: string[] = [];
    const decoder = new TextDecoder();
    let buffer = "";
    for await (const chunk of response.body) {
      buffer += decoder.decode(chunk, { stream: true });
      let newline = buffer.indexOf("\n");
      while (newline >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf("\n");
        if (!line) continue;
        turn.records.push(line);
        const record = JSON.parse(line) as { facts?: Fact[] };
        for (const fact of record.facts ?? []) collect(fact, turn, replies);
        // Returning from the loop releases and cancels the stream.
        if (turn.outcome !== null) {
          turn.reply = replies.join("\n").trim();
          return turn;
        }
      }
    }
    turn.reply = replies.join("\n").trim();
    return turn;
  }
}

function collect(fact: Fact, turn: Turn, replies: string[]): void {
  const { type, data } = fact;
  if (type === "model.started" && typeof data.modelId === "string")
    turn.modelIds.push(data.modelId);
  if (type === "content.completed" && data.kind === "text" && data.phase === "reply") {
    replies.push(String(data.value ?? ""));
  }
  if (data.outcome === "failed" && data.error && typeof data.error === "object") {
    const error = data.error as Record<string, unknown>;
    turn.failures.push({
      type,
      message: `${String(error.code ?? "ERROR")}: ${String(error.message ?? "").slice(0, 300)}`,
    });
  }
  if (type === "turn.settled") turn.outcome = String(data.outcome);
}
