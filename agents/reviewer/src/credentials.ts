/** Mounted secret files the reviewer reads at use time (Compose secrets). */
export const DEFAULT_SECRET_FILES = {
  modelKey: "/run/secrets/reviewer_model_key",
  operatorKey: "/run/secrets/reviewer_eve_key",
  /**
   * This machine's agent key (Ed25519, PKCS#8 PEM), paired with the bridge: it signs for
   * the session tokens the bridge accepts for the Board gateway and for repository access to held
   * review tasks. Empty until the machine is paired. The reviewer holds no Board credential.
   */
  agentKey: "/run/secrets/reviewer_agent_key",
} as const;
