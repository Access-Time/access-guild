import { defaultEveAuth, type EveAuthFn, eveChannel } from "eve/channels/eve";
import { authenticateOperator } from "../../src/bearer-auth.ts";
import { DEFAULT_SECRET_FILES } from "../../src/credentials.ts";

const keyFile = process.env.EVE_KEY_FILE ?? DEFAULT_SECRET_FILES.operatorKey;

const authenticate: EveAuthFn = (request) => authenticateOperator(request, keyFile);

/** Review-attempt references are short opaque ids (Board attempt ids in later slices). */
const ATTEMPT_REFERENCE = /^[A-Za-z0-9._:-]{1,128}$/;

export default eveChannel({
  auth: authenticate,
  // A caller may tag the session with its review attempt as `clientContext.attempt`.
  // It becomes the session title, which diagnostics record as the attempt reference.
  onMessage(ctx) {
    const context = ctx.eve.clientContext;
    const attempt =
      context && typeof context === "object" && !Array.isArray(context)
        ? (context as { attempt?: unknown }).attempt
        : undefined;
    return {
      auth: defaultEveAuth(ctx),
      ...(typeof attempt === "string" && ATTEMPT_REFERENCE.test(attempt) ? { title: attempt } : {}),
    };
  },
});
