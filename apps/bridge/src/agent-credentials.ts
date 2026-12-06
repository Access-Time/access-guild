import {
  createHash,
  createHmac,
  createPublicKey,
  hkdfSync,
  randomInt,
  timingSafeEqual,
  verify,
} from "node:crypto";
import { PAIRING_CODE_TTL_S, SESSION_TTL_S } from "@access-guild/contracts/agent-pairing";
import { AGENT_ROLES, type AgentRole } from "@access-guild/contracts/agent-roles";

export const MIN_SECRET_LENGTH = 32;

const digest = (value: string) => createHash("sha256").update(value).digest();

function derive(secret: string, purpose: string): Buffer {
  return Buffer.from(hkdfSync("sha256", secret, "access-guild-bridge", purpose, 32));
}

export function isAdminBearer(secret: string, authorization: string | null): boolean {
  return !!authorization && timingSafeEqual(digest(authorization), digest(`Bearer ${secret}`));
}

const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const SYMBOLS = 12;
const ROLE_BITS = 5;
const NONCE_BITS = 15;
const MAC_BITS = 40;

export interface PairingCode {
  code: string;
  expiresAt: number;
}

export interface ReadPairingCode {
  roles: AgentRole[];
  use: string;
}

function pairingMac(key: Buffer, name: string, mask: number, minute: number, nonce: number) {
  const mac = createHmac("sha256", key)
    .update(`access-guild/pairing-code/v1\n${name}\n${mask}\n${minute}\n${nonce}`)
    .digest();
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

const TOKEN_HEADER = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString(
  "base64url",
);
const AUDIENCE = "access-guild-bridge";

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

export function looksLikeSessionToken(bearer: string): boolean {
  return bearer.startsWith(`${TOKEN_HEADER}.`) && bearer.split(".").length === 3;
}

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
