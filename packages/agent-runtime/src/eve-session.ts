import { operatorKeyLabel, readCredential } from "./credentials.ts";

/** One tool call of a turn, as Eve's stream recorded it: what was asked and what came back. */
export interface EveCall {
  callId: string;
  name: string;
  input: unknown;
  /** `completed`, `failed`, `rejected`, ...; null while unsettled. */
  outcome: string | null;
  output?: unknown;
  error?: string;
}

/** One settled Eve turn of a session. */
export interface EveTurn {
  sessionId: string;
  /** `completed`, `failed` or `cancelled`; null when the stream ended unsettled. */
  outcome: string | null;
  reply: string;
  /** Why a failed turn failed, as Eve reported it: `auth` needs a provider login. */
  failure: { code: string; category: "auth" | "inference" } | null;
  /** Tool calls the turn made, in order. */
  calls: EveCall[];
  /** The turn's structured result, when it was asked for one (`outputSchema`). */
  result: unknown;
}

/** Per-turn options: a JSON Schema the turn's structured result must satisfy. */
export interface TurnOptions {
  outputSchema?: Record<string, unknown>;
}

/** Sessions on the agent's own Eve API. */
export interface EveSessions {
  /**
   * Starts a fresh session with one message, tagged with an attempt, and awaits its turn.
   * `started` hears the session's ID as soon as Eve created it.
   */
  start(
    message: string,
    attempt: string,
    signal: AbortSignal,
    started?: (sessionId: string) => void,
    options?: TurnOptions,
  ): Promise<EveTurn>;
  /**
   * Sends a follow-up message to a session and awaits that turn (the session's `turn`-th, from 0).
   */
  send(
    sessionId: string,
    message: string,
    turn: number,
    signal: AbortSignal,
    options?: TurnOptions,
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

/** The agent's own Eve API refused, or cannot be given, the operator key: bootstrap fixes it. */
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
  /** The agent's own Eve API, on loopback inside the container. */
  baseUrl: string;
  /** The operator key file; Eve's channel admits only that bearer key. */
  keyFile: string;
  /** The agent whose Eve API this is, as errors name it, e.g. `reviewer`. */
  agent: string;
}

interface Fact {
  type: string;
  data: Record<string, unknown>;
}

const refused = (agent: string, status: number) =>
  new EveConfigError(
    `${operatorKeyLabel(agent)} was refused by the ${agent}'s Eve API (HTTP ${status}); rerun \`pnpm factory bootstrap\``,
  );

const emptyTurn = (sessionId: string): EveTurn => ({
  sessionId,
  outcome: null,
  reply: "",
  failure: null,
  calls: [],
  result: null,
});

/**
 * Reads a session's NDJSON stream until its `index`-th turn (from 0) settles, or, with
 * `index` null, until the stream ends, returning every settled turn read. Each turn keeps its
 * reply text, tool calls and structured result.
 */
async function readTurns(
  sessionId: string,
  stream: Response,
  index: number | null,
): Promise<EveTurn[]> {
  const settled: EveTurn[] = [];
  let turn = emptyTurn(sessionId);
  let replies: string[] = [];
  const decoder = new TextDecoder();
  let buffer = "";
  const finish = () => {
    settled.push({ ...turn, reply: replies.join("\n").trim() });
    turn = emptyTurn(sessionId);
    replies = [];
  };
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
        if (type === "content.completed" && data.kind === "result") turn.result = data.value;
        if (type === "call.requested") {
          const capability = data.capability as { name?: unknown } | undefined;
          turn.calls.push({
            callId: String(data.callId ?? ""),
            name: String(capability?.name ?? data.name ?? data.toolName ?? ""),
            input: data.input,
            outcome: null,
          });
        }
        if (type === "call.settled") {
          const call = turn.calls.find((entry) => entry.callId === String(data.callId ?? ""));
          if (call) {
            call.outcome = String(data.outcome ?? "");
            if (data.output !== undefined) call.output = data.output;
            const error = data.error as { message?: unknown } | string | undefined;
            if (error !== undefined) {
              call.error = String(typeof error === "string" ? error : (error.message ?? "")).slice(
                0,
                500,
              );
            }
          }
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
          finish();
        }
      }
      // Returning releases and cancels the live stream.
      if (index !== null && settled.length > index) return settled;
    }
  }
  return settled;
}

/** Times a turn's stream is reopened after ending before the turn settled. */
const MAX_STREAM_REOPENS = 60;
const REOPEN_PAUSE_MS = 500;

/**
 * The session's `index`-th turn, read from `stream` until it settles. A stream that ends before
 * then (a connection dropped while the model works through a long call) is reopened from the
 * session's first event, until the turn settles, the signal aborts or the reopens run out.
 */
async function turnAt(
  sessionId: string,
  stream: Response,
  index: number,
  reopen?: () => Promise<Response>,
  signal?: AbortSignal,
): Promise<EveTurn> {
  let current = stream;
  for (let reopened = 0; ; reopened++) {
    const turn = (await readTurns(sessionId, current, index))[index];
    if (turn) return turn;
    if (!reopen || signal?.aborted || reopened >= MAX_STREAM_REOPENS) return emptyTurn(sessionId);
    await new Promise((resolve) => setTimeout(resolve, REOPEN_PAUSE_MS));
    current = await reopen();
    if (!current.ok || !current.body) return emptyTurn(sessionId);
  }
}

/**
 * Sessions through the agent's own Eve HTTP API, the same authenticated route operators use.
 * `start` always creates a new session, so a fresh attempt never inherits another conversation;
 * only `resume` returns to an existing one. The attempt reference becomes the session title,
 * which diagnostic evidence records.
 */
export function eveSessions(config: EveSessionsConfig): EveSessions {
  const label = operatorKeyLabel(config.agent);
  const headers = () => {
    let key: string;
    try {
      key = readCredential(config.keyFile, label);
    } catch (error) {
      throw new EveConfigError(error instanceof Error ? error.message : label);
    }
    return { "content-type": "application/json", authorization: `Bearer ${key}` };
  };
  const session = (sessionId: string) =>
    `${config.baseUrl}/eve/v1/session/${encodeURIComponent(sessionId)}`;
  const reopen = (sessionId: string, signal: AbortSignal) => () =>
    fetch(`${session(sessionId)}/stream?startIndex=0`, { headers: headers(), signal });
  return {
    async start(message, attempt, signal, started, options = {}) {
      const created = await fetch(`${config.baseUrl}/eve/v1/session`, {
        method: "POST",
        headers: headers(),
        body: JSON.stringify({ message, clientContext: { attempt }, ...options }),
        signal,
      });
      if (created.status === 401 || created.status === 403)
        throw refused(config.agent, created.status);
      if (!created.ok) throw new Error(`Eve session creation failed: HTTP ${created.status}`);
      const { sessionId } = (await created.json()) as { sessionId: string };
      started?.(sessionId);
      const stream = await fetch(`${session(sessionId)}/stream`, { headers: headers(), signal });
      if (!stream.ok || !stream.body) {
        throw new Error(`Eve session ${sessionId} stream failed: HTTP ${stream.status}`);
      }
      return turnAt(sessionId, stream, 0, reopen(sessionId, signal), signal);
    },
    async send(sessionId, message, turn, signal, options = {}) {
      const sent = await fetch(session(sessionId), {
        method: "POST",
        headers: headers(),
        body: JSON.stringify({ message, ...options }),
        signal,
      });
      if (sent.status === 401 || sent.status === 403) throw refused(config.agent, sent.status);
      if ([404, 409, 410].includes(sent.status)) {
        throw new EveSessionUnavailable(
          `Eve session ${sessionId} cannot continue (HTTP ${sent.status})`,
        );
      }
      if (!sent.ok) throw new Error(`Eve follow-up failed: HTTP ${sent.status}`);
      const stream = await fetch(`${session(sessionId)}/stream?startIndex=0`, {
        headers: headers(),
        signal,
      });
      if (!stream.ok || !stream.body) {
        throw new Error(`Eve session ${sessionId} stream failed: HTTP ${stream.status}`);
      }
      return turnAt(sessionId, stream, turn, reopen(sessionId, signal), signal);
    },
    async resume(sessionId, signal) {
      // From the first line: the session's whole first turn, settled or still running.
      const stream = await fetch(`${session(sessionId)}/stream?startIndex=0`, {
        headers: headers(),
        signal,
      });
      if (stream.status === 401 || stream.status === 403)
        throw refused(config.agent, stream.status);
      if ([404, 409, 410].includes(stream.status)) {
        throw new EveSessionUnavailable(
          `Eve session ${sessionId} cannot be resumed (HTTP ${stream.status})`,
        );
      }
      if (!stream.ok || !stream.body) {
        throw new Error(`Eve session ${sessionId} stream failed: HTTP ${stream.status}`);
      }
      const turn = await turnAt(sessionId, stream, 0, reopen(sessionId, signal), signal);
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
