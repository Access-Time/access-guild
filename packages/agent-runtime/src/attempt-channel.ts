import { defaultEveAuth, eveChannel } from "eve/channels/eve";
import { isAttemptId } from "./attempt-records.ts";
import { authenticateOperator } from "./bearer-auth.ts";
import { agentSecretFiles } from "./credentials.ts";

export const ATTEMPT_ATTRIBUTE = "attempt";

export interface SessionIdentity {
  id?: string;
  auth: { initiator: { attributes: Readonly<Record<string, string | readonly string[]>> } | null };
}

export function attemptOfSession(session: SessionIdentity): string | null {
  const attempt = session.auth.initiator?.attributes[ATTEMPT_ATTRIBUTE];
  return typeof attempt === "string" ? attempt : null;
}

export function attemptChannel(agent: string, env: NodeJS.ProcessEnv = process.env) {
  const keyFile = env.EVE_KEY_FILE ?? agentSecretFiles(agent).operatorKey;
  return eveChannel({
    auth: (request) => authenticateOperator(request, keyFile, agent),
    onMessage(ctx) {
      const context = ctx.eve.clientContext;
      const attempt =
        context && typeof context === "object" && !Array.isArray(context)
          ? (context as { attempt?: unknown }).attempt
          : undefined;
      const auth = defaultEveAuth(ctx);
      if (!isAttemptId(attempt) || !auth) return { auth, clientContext: [] };
      return {
        auth: { ...auth, attributes: { ...auth.attributes, [ATTEMPT_ATTRIBUTE]: attempt } },
        clientContext: [],
        title: attempt,
      };
    },
  });
}
