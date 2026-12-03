import type { ModelCheckConfig } from "@access-guild/agent-runtime/model-endpoint";
import { DEFAULT_SECRET_FILES } from "./credentials.ts";

/** The model endpoint settings the reviewer runs with; the review and the model check share them. */
export function endpointModelConfig(env: NodeJS.ProcessEnv = process.env): ModelCheckConfig {
  return {
    // Read when the reviewer starts; `pnpm factory up` refuses to start without it.
    baseURL: env.MODEL_ENDPOINT_URL ?? "",
    modelId: env.REVIEWER_MODEL ?? "gpt-6.2-sol",
    keyFile: env.MODEL_KEY_FILE ?? DEFAULT_SECRET_FILES.modelKey,
    agent: "reviewer",
    modelSetting: "REVIEWER_MODEL",
  };
}
