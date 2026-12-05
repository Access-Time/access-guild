import {
  EveConfigError,
  type EveSessions,
  type EveTurn,
} from "@access-guild/agent-runtime/eve-session";
import { MODEL_KEY_FIX } from "@access-guild/agent-runtime/model-api";
import { z } from "zod";
import {
  AttemptError,
  type AttemptErrorKind,
  type AttemptInput,
  AttemptStopped,
  ModelCallFailed,
} from "../board/attempt.ts";

const MODEL_CALL_FAILED = "MODEL_CALL_FAILED";
const SCHEMA_NOT_FULFILLED = "OUTPUT_SCHEMA_NOT_FULFILLED";
const MAX_CORRECTIONS = 2;
const MAX_CORRECTION_ISSUES = 20;
const MAX_FAILURE_ISSUES = 5;

export class AnalysisError extends AttemptError {
  constructor(kind: AttemptErrorKind, message: string, fix?: string) {
    super(kind, message, fix ?? (kind === "auth" ? MODEL_KEY_FIX : "`pnpm factory bootstrap`"));
    this.name = "AnalysisError";
  }
}

export interface CheckedSessionOptions<Output, Fields> {
  sessions: EveSessions;
  input: AttemptInput<unknown>;
  brief: string;
  resultName: string;
  output: z.ZodType<Output>;
  check(output: Output): Promise<string[]>;
  result(output: Output, sessionId: string): Promise<Fields>;
  bind(fields: Fields): unknown;
}

type CheckedTurn<Output> =
  | { accepted: true; output: Output }
  | { accepted: false; issues: string[] };

export async function checkedSession<Output, Fields>(
  options: CheckedSessionOptions<Output, Fields>,
): Promise<Fields> {
  const { sessions, input, resultName } = options;
  const { attemptId, signal, recordSession } = input;
  const outputSchema = z.toJSONSchema(options.output);
  const cancelWhenObsolete = (id: string) => {
    const obsolete = () => {
      if (signal.reason instanceof AttemptStopped && signal.reason.why !== "stopping") {
        sessions.cancel(id).catch(() => {});
      }
    };
    if (signal.aborted) obsolete();
    else signal.addEventListener("abort", obsolete, { once: true });
  };

  const checkTurn = async (turn: EveTurn): Promise<CheckedTurn<Output>> => {
    if (turn.outcome !== "completed") {
      return {
        accepted: false,
        issues: [
          `the turn ended without the structured ${resultName}: return the complete ${resultName}`,
        ],
      };
    }
    const parsed = options.output.safeParse(turn.result ?? jsonIn(turn.reply));
    if (!parsed.success) return { accepted: false, issues: schemaIssues(parsed.error, resultName) };
    const issues = await options.check(parsed.data);
    return issues.length === 0
      ? { accepted: true, output: parsed.data }
      : { accepted: false, issues };
  };

  let turn = await settle(
    sessions.start(
      options.brief,
      attemptId,
      signal,
      (id) => {
        recordSession(id);
        cancelWhenObsolete(id);
      },
      { outputSchema },
    ),
  );
  const { sessionId } = turn;

  for (let corrections = 0; ; corrections++) {
    const checked = await checkTurn(turn);
    if (checked.accepted) {
      const fields = await options.result(checked.output, sessionId);
      bound(resultName, () => options.bind(fields));
      return fields;
    }
    if (corrections === MAX_CORRECTIONS) {
      throw new Error(
        `${resultName} rejected after ${MAX_CORRECTIONS} corrections: ${checked.issues.slice(0, MAX_FAILURE_ISSUES).join("; ")}`,
      );
    }
    turn = await settle(
      sessions.send(sessionId, correction(resultName, checked.issues), corrections + 1, signal, {
        outputSchema,
      }),
    );
  }
}

export function schemaIssues(
  error: { issues: readonly { path: readonly PropertyKey[]; message: string }[] },
  root: string,
): string[] {
  return error.issues
    .slice(0, 10)
    .map((issue) => `${issue.path.map(String).join(".") || root}: ${issue.message}`);
}

function bound(resultName: string, bind: () => unknown): void {
  try {
    bind();
  } catch (error) {
    const issues =
      error instanceof z.ZodError
        ? schemaIssues(error, resultName).slice(0, MAX_FAILURE_ISSUES).join("; ")
        : error instanceof Error
          ? error.message
          : String(error);
    throw new Error(`${resultName} refused by its contract: ${issues}`);
  }
}

function correction(resultName: string, issues: string[]): string {
  return [
    `Your ${resultName} cannot be accepted yet:`,
    ...issues.slice(0, MAX_CORRECTION_ISSUES).map((issue) => `- ${issue}`),
    "",
    `Read what you still need, fix these points, and return the complete ${resultName} again.`,
  ].join("\n");
}

async function settle(turn: Promise<EveTurn>): Promise<EveTurn> {
  const settled = await turn.catch((error: unknown) => {
    if (error instanceof EveConfigError) throw new AnalysisError("config", error.message);
    throw error;
  });
  if (settled.outcome === "completed") return settled;
  if (settled.failure?.code === SCHEMA_NOT_FULFILLED) return settled;
  const ended = `Eve session ${settled.sessionId} ${settled.outcome ?? "ended unsettled"}`;
  if (settled.failure?.category === "auth") {
    throw new AnalysisError(
      "auth",
      `${ended} (${settled.failure.code}): the model provider refused the model API's login; renew the provider login where the model API runs`,
    );
  }
  const failure = settled.failure ? `${ended} (${settled.failure.code})` : ended;
  if (settled.failure?.code === MODEL_CALL_FAILED) throw new ModelCallFailed(failure);
  throw new Error(failure);
}

function jsonIn(reply: string): unknown {
  const fenced = reply.match(/```(?:json)?\s*\n([\s\S]*?)\n```/)?.[1];
  const text = fenced ?? reply.slice(reply.indexOf("{"), reply.lastIndexOf("}") + 1);
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
