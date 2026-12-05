import { operatorKeyLabel, readCredential } from "./credentials.ts";

export interface EveCall {
  callId: string;
  name: string;
  input: unknown;
  outcome: string | null;
  output?: unknown;
  error?: string;
}

export interface EveTurn {
  sessionId: string;
  outcome: string | null;
  reply: string;
  failure: { code: string; category: "auth" | "inference" } | null;
  calls: EveCall[];
  result: unknown;
}

export interface TurnOptions {
  outputSchema?: Record<string, unknown>;
}

export interface EveSessions {
  start(
    message: string,
    attempt: string,
    signal: AbortSignal,
    started?: (sessionId: string) => void,
    options?: TurnOptions,
  ): Promise<EveTurn>;
  send(
    sessionId: string,
    message: string,
    turn: number,
    signal: AbortSignal,
    options?: TurnOptions,
  ): Promise<EveTurn>;
  cancel(sessionId: string): Promise<void>;
}

export class EveConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EveConfigError";
  }
}

const AUTH_FAILURE = /\b40[13]\b|unauthori[sz]ed|forbidden|invalid api key|authenticat/i;

export interface EveSessionsConfig {
  baseUrl: string;
  keyFile: string;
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
      if (index !== null && settled.length > index) return settled;
    }
  }
  return settled;
}

const MAX_STREAM_REOPENS = 60;
const REOPEN_PAUSE_MS = 500;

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
        throw new Error(`Eve session ${sessionId} cannot continue (HTTP ${sent.status})`);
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
