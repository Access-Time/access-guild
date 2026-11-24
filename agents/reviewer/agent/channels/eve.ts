import { defaultEveAuth, type EveAuthFn, eveChannel } from "eve/channels/eve";
import { authenticateOperator } from "../../src/bearer-auth.ts";
import { DEFAULT_SECRET_FILES } from "../../src/credentials.ts";
import { REVIEW_ATTEMPT_ATTRIBUTE } from "../../src/review-tools.ts";

const keyFile = process.env.EVE_KEY_FILE ?? DEFAULT_SECRET_FILES.operatorKey;

const authenticate: EveAuthFn = (request) => authenticateOperator(request, keyFile);

/** Review-attempt references are short opaque ids (Board attempt ids). */
const ATTEMPT_REFERENCE = /^[A-Za-z0-9._:-]{1,128}$/;

export default eveChannel({
  auth: authenticate,
  // An operator-authenticated caller (the Board worker) tags the session with its review attempt
  // as `clientContext.attempt`. It becomes the session title, which diagnostics record, and an
  // attribute of the session's authenticated identity, which selects the attempt's snapshot for
  // the review tools. The model sees neither and cannot change them.
  onMessage(ctx) {
    const context = ctx.eve.clientContext;
    const attempt =
      context && typeof context === "object" && !Array.isArray(context)
        ? (context as { attempt?: unknown }).attempt
        : undefined;
    const auth = defaultEveAuth(ctx);
    if (typeof attempt !== "string" || !ATTEMPT_REFERENCE.test(attempt) || !auth) return { auth };
    return {
      auth: { ...auth, attributes: { ...auth.attributes, [REVIEW_ATTEMPT_ATTRIBUTE]: attempt } },
      title: attempt,
    };
  },
});
