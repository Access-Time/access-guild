/** Mounted secret files the reviewer reads at use time (Compose secrets). */
export const DEFAULT_SECRET_FILES = {
  modelKey: "/run/secrets/reviewer_model_key",
  operatorKey: "/run/secrets/reviewer_eve_key",
  /**
   * Reviewer access key: the GitHub bridge accepts it for the Board gateway and for repository
   * access to held review tasks. The reviewer holds no Board credential.
   */
  bridgeKey: "/run/secrets/reviewer_bridge_key",
} as const;

/** Runtime secrets the reviewer's evidence store redacts, by label, with their mounted files. */
export function evidenceSecretFiles(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  return {
    "model endpoint key": env.MODEL_KEY_FILE ?? DEFAULT_SECRET_FILES.modelKey,
    "reviewer operator key": env.EVE_KEY_FILE ?? DEFAULT_SECRET_FILES.operatorKey,
    "reviewer access key": env.BRIDGE_KEY_FILE ?? DEFAULT_SECRET_FILES.bridgeKey,
  };
}
