import { type EveAuthFn, eveChannel } from "eve/channels/eve";
import { authenticateOperator } from "../../src/bearer-auth.ts";

const keyFile = process.env.EVE_KEY_FILE ?? "/run/secrets/reviewer_eve_key";

const authenticate: EveAuthFn = (request) => authenticateOperator(request, keyFile);

export default eveChannel({ auth: authenticate });
