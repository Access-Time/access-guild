import { AgentSessionUnavailable } from "@access-guild/agent-runtime/agent-session";
import type { AgentCredential } from "@access-guild/agent-worker/board-access";
import {
  BridgeCredentialUnavailable,
  type BridgeSourceOptions,
  bridgeRepositorySource as bridgeSource,
} from "./repository-access.ts";
import type { RepositorySource } from "./repository-workspace.ts";

export function bridgeRepositorySource(
  options: Omit<BridgeSourceOptions, "sessionToken"> & { credential: AgentCredential },
): RepositorySource {
  const { credential, ...rest } = options;
  return bridgeSource({
    ...rest,
    sessionToken: async () => {
      try {
        return await credential.bearer();
      } catch (error) {
        if (error instanceof AgentSessionUnavailable) {
          throw new BridgeCredentialUnavailable(error.message);
        }
        throw error;
      }
    },
  });
}
