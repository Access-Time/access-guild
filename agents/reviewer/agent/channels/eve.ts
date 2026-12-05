import { authenticateOperator } from "@access-guild/agent-runtime/bearer-auth";
import { defaultEveAuth, type EveAuthFn, eveChannel } from "eve/channels/eve";
import { DEFAULT_SECRET_FILES } from "../../src/credentials.ts";
import { REVIEW_ATTEMPT_ATTRIBUTE } from "../../src/tools/review-tools.ts";
import { isAttemptId } from "../../src/workspace/attempt-records.ts";

const keyFile = process.env.EVE_KEY_FILE ?? DEFAULT_SECRET_FILES.operatorKey;

const authenticate: EveAuthFn = (request) => authenticateOperator(request, keyFile, "reviewer");

export default eveChannel({
  auth: authenticate,
  onMessage(ctx) {
    const context = ctx.eve.clientContext;
    const attempt =
      context && typeof context === "object" && !Array.isArray(context)
        ? (context as { attempt?: unknown }).attempt
        : undefined;
    const auth = defaultEveAuth(ctx);
    if (!isAttemptId(attempt) || !auth) return { auth, clientContext: [] };
    return {
      auth: { ...auth, attributes: { ...auth.attributes, [REVIEW_ATTEMPT_ATTRIBUTE]: attempt } },
      clientContext: [],
      title: attempt,
    };
  },
});
