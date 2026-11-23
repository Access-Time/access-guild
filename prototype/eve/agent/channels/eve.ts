import { readFileSync } from "node:fs";
import { timingSafeEqual } from "node:crypto";
import { eveChannel, type EveAuthFn } from "eve/channels/eve";

const authenticate: EveAuthFn = (request) => {
  const expected = Buffer.from(readFileSync("/run/secrets/eve_key", "utf8").trim());
  const header = request.headers.get("authorization") ?? "";
  if (!header.startsWith("Bearer ")) return null;
  const provided = Buffer.from(header.slice(7));
  if (expected.length === 0 || provided.length !== expected.length) return null;
  if (!timingSafeEqual(provided, expected)) return null;
  return {
    authenticator: "hello-poc",
    principalId: "local-operator",
    principalType: "service",
    attributes: {},
  };
};

export default eveChannel({ auth: authenticate });
