import type { ModelCheckConfig } from "@access-guild/agent-runtime/model-api";
import { DEFAULT_SECRET_FILES } from "../credentials.ts";

/** The model API settings the reviewer runs with; the review and the model check share them. */
export function modelApiConfig(env: NodeJS.ProcessEnv = process.env): ModelCheckConfig {
  return {
    // Read when the reviewer starts; `pnpm factory up` refuses to start without it.
    baseURL: env.MODEL_API_URL ?? "",
    modelId: env.REVIEWER_MODEL ?? "gpt-6.2-sol",
    keyFile: env.MODEL_KEY_FILE ?? DEFAULT_SECRET_FILES.modelKey,
    agent: "reviewer",
    modelSetting: "REVIEWER_MODEL",
  };
}
