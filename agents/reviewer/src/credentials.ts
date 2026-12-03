/** Mounted secret files the reviewer reads at use time (Compose secrets). */
export const DEFAULT_SECRET_FILES = {
  modelKey: "/run/secrets/reviewer_model_key",
  operatorKey: "/run/secrets/reviewer_eve_key",
  /**
   * This machine's agent key (Ed25519, PKCS#8 PEM), paired with the GitHub bridge: it signs for
   * the session tokens the bridge accepts for the Board gateway and for repository access to held
   * review tasks. Empty until the machine is paired. The reviewer holds no Board credential.
   */
  agentKey: "/run/secrets/reviewer_agent_key",
  /**
   * The legacy reviewer access key, used only while no agent key is paired: the GitHub bridge
   * accepts it while its `REVIEWER_ACCESS_KEY` is set.
   */
  bridgeKey: "/run/secrets/reviewer_bridge_key",
} as const;
