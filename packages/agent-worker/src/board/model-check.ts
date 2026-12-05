import { errorText } from "./worker-context.ts";

export interface CheckRefusal {
  kind: "auth" | "config";
  message: string;
  fix: string;
}

export type ModelReadiness = null | { unavailable: string } | { refused: CheckRefusal };

export interface ModelCheckOptions {
  modelCheck?: (signal: AbortSignal) => Promise<void>;
  checkRefusal?: (error: unknown) => CheckRefusal | null;
  modelPauseMs?: { min: number; max: number };
}

const DEFAULT_MODEL_PAUSE_MS = { min: 60_000, max: 5 * 60_000 };

export function modelGate(options: ModelCheckOptions, log: (line: string) => void) {
  const modelPauseMs = options.modelPauseMs ?? DEFAULT_MODEL_PAUSE_MS;
  let modelDownUntil = 0;
  let modelPause = modelPauseMs.min;

  async function modelReady(signal: AbortSignal): Promise<ModelReadiness> {
    if (!options.modelCheck) return null;
    try {
      await options.modelCheck(signal);
    } catch (error) {
      if (signal.aborted) return null;
      const detail =
        error && typeof error === "object" && "detail" in error && error.detail
          ? ` (model API said: ${String(error.detail).slice(0, 300)})`
          : "";
      const refused = options.checkRefusal?.(error);
      if (refused) {
        log(`model check refused (${refused.kind}): ${refused.message}${detail}`);
        return { refused };
      }
      const reason = errorText(error);
      modelDownUntil = Date.now() + modelPause;
      log(
        `model check failed: ${reason}${detail}; claiming nothing for ${modelPause / 1000}s, then checking again`,
      );
      modelPause = Math.min(modelPause * 2, modelPauseMs.max);
      return { unavailable: reason };
    }
    if (modelDownUntil > 0) log("model check passed; claiming work again");
    modelDownUntil = 0;
    modelPause = modelPauseMs.min;
    return null;
  }

  return { modelReady, downUntil: () => modelDownUntil };
}
