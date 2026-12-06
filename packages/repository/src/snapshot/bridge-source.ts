import { AgentSessionUnavailable, agentSession } from "@access-guild/agent-runtime/agent-session";
import { agentSecretFiles } from "@access-guild/agent-runtime/credentials";
import type { AgentRole } from "@access-guild/contracts/agent-roles";
import {
  BridgeCredentialUnavailable,
  type BridgeSourceOptions,
  bridgeRepositorySource as bridgeSource,
} from "./repository-access.ts";
import type { RepositorySource } from "./repository-workspace.ts";

export interface BridgeCredential {
  bearer(): Promise<string>;
}

export function bridgeCredential(env: NodeJS.ProcessEnv, role: AgentRole): BridgeCredential {
  const bridgeUrl = env.BRIDGE_URL?.trim();
  if (!bridgeUrl) {
    return {
      bearer: async () => {
        throw new BridgeCredentialUnavailable("BRIDGE_URL is not set");
      },
    };
  }
  const session = agentSession({
    bridgeUrl: new URL(bridgeUrl).origin,
    keyFile: env.AGENT_KEY_FILE?.trim() || agentSecretFiles(role).agentKey,
    role,
  });
  return { bearer: () => session.token() };
}

export function bridgeRepositorySource(
  options: Omit<BridgeSourceOptions, "sessionToken"> & { credential: BridgeCredential },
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
