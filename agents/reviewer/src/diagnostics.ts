import type { InstrumentationEvents } from "eve/instrumentation";
import {
  type EvidenceInput,
  EvidencePersistenceError,
  type EvidenceStore,
  type FailureCategory,
  type FailureSummary,
} from "./evidence-store.ts";

type FailureSource = "model" | "call" | "session";

/** Serializable, bounded description of a failure; never the raw error object. */
function failure(error: unknown, source: FailureSource): Omit<FailureSummary, "type"> {
  const details = error && typeof error === "object" ? (error as Record<string, unknown>) : {};
  const name = typeof details.name === "string" ? details.name : "Error";
  const message = (
    typeof details.message === "string" ? details.message : String(error ?? "unknown failure")
  ).slice(0, 500);
  const statusCode = typeof details.statusCode === "number" ? details.statusCode : undefined;
  return {
    category: classify(source, message, statusCode),
    name,
    message,
    ...(statusCode === undefined ? {} : { statusCode }),
  };
}

/** Credential/config problems that need operator action, as raised by this package's readers. */
const CONFIG_FAILURE = /(model endpoint key|operator key) is (unreadable|empty)/i;
const AUTH_FAILURE = /invalid api key|unauthori[sz]ed|forbidden/i;

/**
 * Auth and config failures need the operator (login, bootstrap); inference failures are
 * provider or model problems; tool failures come from capabilities the model called.
 */
function classify(source: FailureSource, message: string, statusCode?: number): FailureCategory {
  if (statusCode === 401 || statusCode === 403) return "auth";
  if (CONFIG_FAILURE.test(message)) return "config";
  if (source === "call") return "tool";
  if (statusCode === undefined && AUTH_FAILURE.test(message)) return "auth";
  return "inference";
}

/** Eve reports the compatible provider as `<name>.chat`; operators see `<name>/<model>`. */
function modelIdentity(provider: string, modelId: string): string {
  return `${provider.split(".")[0]}/${modelId}`;
}

/** A provider request's tool entry names the tool directly or under `function`. */
function toolName(tool: unknown): string {
  const entry = (tool ?? {}) as { name?: unknown; function?: { name?: unknown } };
  const name = entry.name ?? entry.function?.name;
  return typeof name === "string" ? name.slice(0, 100) : "(unnamed)";
}

/**
 * Maps Eve lifecycle events to durable local evidence. Handlers receive the live event
 * objects; only selected, serializable fields are recorded.
 */
export interface DiagnosticsOptions {
  /** Operational log sink for failures to persist evidence. Defaults to stderr. */
  report?: (message: string) => void;
}

export function createDiagnostics(
  store: EvidenceStore,
  options: DiagnosticsOptions = {},
): { events: InstrumentationEvents } {
  const report = options.report ?? ((message: string) => console.error(message));
  // Evidence loss must be visible but must not fail the review turn it describes.
  const record = (input: EvidenceInput) => {
    try {
      store.record(input);
    } catch (error) {
      if (!(error instanceof EvidencePersistenceError)) throw error;
      report(`[diagnostics] persistence failure: ${error.message}`);
    }
  };

  return {
    events: {
      "session.started": (event) =>
        record({
          type: event.type,
          sessionId: event.sessionId,
          data: {
            attempt: event.title ?? null,
            channel: event.channelKind ?? null,
            audience: event.channelAudience ?? null,
          },
        }),
      "turn.started": (event) =>
        record({
          type: event.type,
          sessionId: event.sessionId,
          turnId: event.turnId,
          data: { sequence: event.sequence },
        }),
      "delivery.consumed": (event) =>
        record({
          type: event.type,
          sessionId: event.sessionId,
          ...(event.turnId ? { turnId: event.turnId } : {}),
          data: { deliveryId: event.deliveryId, message: event.input?.message ?? null },
        }),
      "model.started": (event) =>
        record({
          type: event.type,
          sessionId: event.scope.sessionId,
          ...(event.scope.turnId ? { turnId: event.scope.turnId } : {}),
          data: {
            runId: event.scope.runId,
            modelId: modelIdentity(event.operation.provider, event.operation.modelId),
          },
        }),
      // The tool inventory the model was actually offered, by name: what a provider request
      // carried, not what configuration says. Absent when the trace policy omits inputs.
      "model.call.started": (event) =>
        record({
          type: event.type,
          sessionId: event.scope.sessionId,
          ...(event.scope.turnId ? { turnId: event.scope.turnId } : {}),
          data: {
            runId: event.scope.runId,
            tools: (event.input?.tools ?? []).map((tool) => toolName(tool)),
          },
        }),
      "model.call.settled": (event) =>
        record({
          type: event.type,
          sessionId: event.scope.sessionId,
          ...(event.scope.turnId ? { turnId: event.scope.turnId } : {}),
          data:
            event.outcome === "completed"
              ? {
                  runId: event.scope.runId,
                  outcome: event.outcome,
                  finishReason: event.finishReason,
                  responseModelId: event.responseModelId ?? null,
                  usage: event.usage,
                  content: event.content ?? null,
                }
              : {
                  runId: event.scope.runId,
                  outcome: event.outcome,
                  failure: failure(event.error, "model"),
                },
        }),
      "model.retried": (event) =>
        record({
          type: event.type,
          sessionId: event.scope.sessionId,
          ...(event.scope.turnId ? { turnId: event.scope.turnId } : {}),
          data: { runId: event.scope.runId, failure: failure(event.error, "model") },
        }),
      "model.settled": (event) =>
        record({
          type: event.type,
          sessionId: event.scope.sessionId,
          ...(event.scope.turnId ? { turnId: event.scope.turnId } : {}),
          data: {
            runId: event.scope.runId,
            outcome: event.outcome,
            ...(event.error === undefined ? {} : { failure: failure(event.error, "model") }),
          },
        }),
      "call.requested": (event) =>
        record({
          type: event.type,
          sessionId: event.scope.sessionId,
          ...(event.scope.turnId ? { turnId: event.scope.turnId } : {}),
          data: {
            key: event.idempotencyKey,
            callId: event.callId,
            toolName: event.toolName,
            capability: event.capability,
            input: event.input,
          },
        }),
      "call.settled": (event) =>
        record({
          type: event.type,
          sessionId: event.scope.sessionId,
          ...(event.scope.turnId ? { turnId: event.scope.turnId } : {}),
          data: {
            key: event.idempotencyKey,
            outcome: event.outcome,
            ...(event.output === undefined ? {} : { output: event.output }),
            ...(event.durationMs === undefined ? {} : { durationMs: event.durationMs }),
            ...(event.outcome === "failed" ? { failure: failure(event.error, "call") } : {}),
          },
        }),
      "turn.settled": (event) =>
        record({
          type: event.type,
          sessionId: event.sessionId,
          turnId: event.turnId,
          data: {
            outcome: event.outcome,
            ...(event.error === undefined ? {} : { failure: failure(event.error, "session") }),
          },
        }),
      "session.ended": (event) =>
        record({
          type: event.type,
          sessionId: event.sessionId,
          ...(event.turnId ? { turnId: event.turnId } : {}),
          data: {
            outcome: event.outcome,
            ...(event.error === undefined ? {} : { failure: failure(event.error, "session") }),
          },
        }),
    },
  };
}
