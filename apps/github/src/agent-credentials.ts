import {
  createHash,
  createHmac,
  createPublicKey,
  hkdfSync,
  randomInt,
  timingSafeEqual,
  verify,
} from "node:crypto";
import {
  AGENT_ROLES,
  type AgentRole,
  PAIRING_CODE_TTL_S,
  SESSION_TTL_S,
} from "@access-guild/contracts/agent-pairing";

/**
 * What the bridge derives from `AGENT_ADMIN_SECRET`: the operator's admin authentication, the MAC
 * of pairing codes and the signature of session tokens. Each use has its own key (HKDF-SHA256
 * with its purpose), so a value made for one use is never valid for another. Nothing here is
 * stored: a pairing code and a session token carry what the bridge needs to check them, and
 * changing the admin secret invalidates every outstanding code and token at once.
 */

/** A random secret of this length is far beyond guessing; shorter values are refused. */
export const MIN_SECRET_LENGTH = 32;

const digest = (value: string) => createHash("sha256").update(value).digest();

function derive(secret: string, purpose: string): Buffer {
  return Buffer.from(hkdfSync("sha256", secret, "access-guild-bridge", purpose, 32));
}

/** Whether `authorization` is the admin secret as a bearer, compared in constant time. */
export function isAdminBearer(secret: string, authorization: string | null): boolean {
  return !!authorization && timingSafeEqual(digest(authorization), digest(`Bearer ${secret}`));
}

// Pairing codes. Twelve Crockford base32 symbols (60 bits), shown as XXXX-XXXX-XXXX: the roles
// as a bit mask over AGENT_ROLES (5 bits), a nonce (15 bits) and a MAC (40 bits) over the name,
// the roles, the minute the code was made and the nonce. The bridge keeps nothing per code: it
// recomputes the MAC for each minute of the last ten, and the registry record's ID, made from the
// minute and nonce, makes the code work once.

const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const SYMBOLS = 12;
const ROLE_BITS = 5;
const NONCE_BITS = 15;
const MAC_BITS = 40;

export interface PairingCode {
  code: string;
  expiresAt: number;
}

/** What a valid code gives: the roles it was made for, and the code's one-use identity. */
export interface ReadPairingCode {
  roles: AgentRole[];
  /** `<minute>-<nonce>`: the same code always has it; no other code of the name has it. */
  use: string;
}

function pairingMac(key: Buffer, name: string, mask: number, minute: number, nonce: number) {
  const mac = createHmac("sha256", key)
    .update(`access-guild/pairing-code/v1\n${name}\n${mask}\n${minute}\n${nonce}`)
    .digest();
  // The first 40 bits, as a number (fits in a double exactly).
  return mac.readUIntBE(0, MAC_BITS / 8);
}

export function createPairingCode(
  secret: string,
  input: { name: string; roles: readonly AgentRole[] },
  now = Date.now(),
): PairingCode {
  const key = derive(secret, "pairing-code/v1");
  const mask = input.roles.reduce((bits, role) => bits | (1 << AGENT_ROLES.indexOf(role)), 0);
  const minute = Math.floor(now / 60_000);
  const nonce = randomInt(2 ** NONCE_BITS);
  const mac = pairingMac(key, input.name, mask, minute, nonce);
  let value =
    (BigInt(mask) << BigInt(NONCE_BITS + MAC_BITS)) | (BigInt(nonce) << 40n) | BigInt(mac);
  let symbols = "";
  for (let i = 0; i < SYMBOLS; i++) {
    symbols = ALPHABET[Number(value & 31n)] + symbols;
    value >>= 5n;
  }
  return {
    code: `${symbols.slice(0, 4)}-${symbols.slice(4, 8)}-${symbols.slice(8)}`,
    expiresAt: minute * 60_000 + PAIRING_CODE_TTL_S * 1000,
  };
}

/**
 * The roles of a code made for `name` in the last ten minutes, or null for a wrong, expired or
 * malformed code. Letters are read as people type them: any case, `O` as zero, `I` and `L` as one,
 * hyphens and spaces ignored.
 */
export function readPairingCode(
  secret: string,
  code: string,
  name: string,
  now = Date.now(),
): ReadPairingCode | null {
  const symbols = code.toUpperCase().replace(/[\s-]/g, "").replace(/O/g, "0").replace(/[IL]/g, "1");
  if (symbols.length !== SYMBOLS) return null;
  let value = 0n;
  for (const symbol of symbols) {
    const index = ALPHABET.indexOf(symbol);
    if (index < 0) return null;
    value = (value << 5n) | BigInt(index);
  }
  const mac = Number(value & ((1n << BigInt(MAC_BITS)) - 1n));
  const nonce = Number((value >> BigInt(MAC_BITS)) & ((1n << BigInt(NONCE_BITS)) - 1n));
  const mask = Number(value >> BigInt(NONCE_BITS + MAC_BITS));
  const roles = AGENT_ROLES.filter((_, index) => mask & (1 << index));
  if (roles.length === 0 || mask >> AGENT_ROLES.length !== 0 || mask >= 1 << ROLE_BITS) {
    return null;
  }
  const key = derive(secret, "pairing-code/v1");
  const expected = Buffer.alloc(MAC_BITS / 8);
  expected.writeUIntBE(mac, 0, MAC_BITS / 8);
  const current = Math.floor(now / 60_000);
  for (let minute = current; minute * 60_000 + PAIRING_CODE_TTL_S * 1000 > now; minute--) {
    const candidate = Buffer.alloc(MAC_BITS / 8);
    candidate.writeUIntBE(pairingMac(key, name, mask, minute, nonce), 0, MAC_BITS / 8);
    if (timingSafeEqual(candidate, expected)) return { roles, use: `${minute}-${nonce}` };
  }
  return null;
}

// Session tokens: JWTs (HS256) bound to one machine's name, one role and its key's fingerprint.
// `@vercel/board` reads a JWT's `exp` and asks for the bearer again a minute before it, which is
// how the reviewer's Board handle picks up a renewed token.

const TOKEN_HEADER = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString(
  "base64url",
);
const AUDIENCE = "access-guild-bridge";

/** Who a session token stands for. */
export interface SessionClaims {
  name: string;
  role: AgentRole;
  fingerprint: string;
  expiresAt: number;
}

export function issueSessionToken(
  secret: string,
  input: { name: string; role: AgentRole; fingerprint: string },
  now = Date.now(),
): { token: string; expiresAt: number } {
  const iat = Math.floor(now / 1000);
  const exp = iat + SESSION_TTL_S;
  const payload = Buffer.from(
    JSON.stringify({
      aud: AUDIENCE,
      sub: input.name,
      role: input.role,
      fpr: input.fingerprint,
      iat,
      exp,
    }),
  ).toString("base64url");
  const signed = `${TOKEN_HEADER}.${payload}`;
  const signature = createHmac("sha256", derive(secret, "session-token/v1"))
    .update(signed)
    .digest("base64url");
  return { token: `${signed}.${signature}`, expiresAt: exp * 1000 };
}

/** Whether a bearer is shaped as a session token (a JWT), rather than a legacy access key. */
export function looksLikeSessionToken(bearer: string): boolean {
  return bearer.startsWith(`${TOKEN_HEADER}.`) && bearer.split(".").length === 3;
}

/**
 * A session token's claims; `expired` for a genuine token past its expiry; null for anything
 * else. The signature is checked, in constant time, before anything in the token is read.
 */
export function readSessionToken(
  secret: string,
  token: string,
  now = Date.now(),
): SessionClaims | "expired" | null {
  const [header, payload, signature, ...rest] = token.split(".");
  if (header !== TOKEN_HEADER || !payload || !signature || rest.length > 0) return null;
  const expected = createHmac("sha256", derive(secret, "session-token/v1"))
    .update(`${header}.${payload}`)
    .digest();
  const given = Buffer.from(signature, "base64url");
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  let claims: Record<string, unknown>;
  try {
    claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  const { aud, sub, role, fpr, exp } = claims;
  if (
    aud !== AUDIENCE ||
    typeof sub !== "string" ||
    typeof fpr !== "string" ||
    typeof exp !== "number" ||
    !(AGENT_ROLES as readonly unknown[]).includes(role)
  ) {
    return null;
  }
  if (exp * 1000 <= now) return "expired";
  return { name: sub, role: role as AgentRole, fingerprint: fpr, expiresAt: exp * 1000 };
}

/** Whether `signature` is the Ed25519 signature of `message` by `publicKey` (raw, base64url). */
export function verifyAgentSignature(
  publicKey: string,
  message: string,
  signature: string,
): boolean {
  try {
    const key = createPublicKey({
      key: { kty: "OKP", crv: "Ed25519", x: publicKey },
      format: "jwk",
    });
    return verify(null, Buffer.from(message), key, Buffer.from(signature, "base64url"));
  } catch {
    return false;
  }
}
