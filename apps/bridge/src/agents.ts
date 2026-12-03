import {
  AGENTS_ROUTE,
  agentKeyFingerprint,
  pairingCodeRequest,
  pairRequest,
  revokeRequest,
  rotateRequest,
  rotationChallenge,
  SIGNATURE_WINDOW_S,
  sessionChallenge,
  sessionRequest,
} from "@access-guild/contracts/agent-pairing";
import { BoardError } from "@vercel/board";
import type { z } from "zod";
import { BridgeConfigError } from "./admission.ts";
import {
  createPairingCode,
  isAdminBearer,
  issueSessionToken,
  looksLikeSessionToken,
  MIN_SECRET_LENGTH,
  readPairingCode,
  readSessionToken,
  verifyAgentSignature,
} from "./agent-credentials.ts";
import {
  type AgentRegistry,
  agentRegistry,
  agentViewOf,
  type RegistryBoard,
  RegistryConflict,
} from "./agent-registry.ts";

/**
 * The query parameter a deployment rewrite carries the path below `/api/agents` in, when the
 * function sees the rewritten URL rather than the one the caller sent.
 */
export const AGENTS_PATH_PARAM = "agents-path";

/** Bodies are a few hundred bytes; anything above this is refused before it is parsed. */
const MAX_BODY_BYTES = 4096;
/** `seen` is relabeled at most this often per key, so token renewals stay one Board read. */
const SEEN_INTERVAL_MS = 5 * 60_000;

export interface AgentsConfig {
  /** `AGENT_ADMIN_SECRET`; checked where it is used, never echoed. */
  agentAdminSecret?: string | undefined;
  /** `BOARD_AGENT_REGISTRY_CHANNEL`, `agents` by default. */
  registryChannel: string;
}

export interface AgentsOptions {
  /** Throws a `BridgeConfigError` naming what is missing; never echoes values. */
  config: () => AgentsConfig;
  /** The bridge's Board handle as its `registry` profile, narrowed to the registry channel. */
  board: RegistryBoard;
  log?: (entry: Record<string, unknown>) => void;
  now?: () => number;
  /**
   * Requests one caller may make per minute to the routes that take a pairing code or a signature,
   * counted in this function instance only: a brake on guessing, not a guarantee.
   */
  attemptsPerMinute?: number;
}

class Refusal extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, reason: string) {
    super(reason);
    this.status = status;
    this.code = code;
  }
}

/**
 * The agent pairing routes, under `/api/agents`:
 *
 * - `POST /pairing-codes` (admin secret): a one-use pairing code for a machine's name and roles;
 * - `POST /pair` (pairing code): records the machine's public key in the agent registry;
 * - `POST /session` (signature): a session token for one role of a paired, active key;
 * - `POST /rotate` (signatures by the old and the new key): replaces the machine's key;
 * - `GET /` (admin secret or session token): the registry's machines;
 * - `POST /revoke` (admin secret): ends every active key of a machine.
 *
 * The admin secret, pairing codes, signatures and session tokens are never logged. Codes and
 * tokens are stateless (see `agent-credentials.ts`); the registry on Board is the only record.
 */
export function createAgentsHandler(
  options: AgentsOptions,
): (request: Request) => Promise<Response> {
  const log = options.log ?? ((entry) => console.info(JSON.stringify(entry)));
  const now = options.now ?? Date.now;
  const attempts = rateLimit(options.attemptsPerMinute ?? 20, now);

  return async (request) => {
    const path = agentsPath(new URL(request.url));
    const route = `${request.method} ${path}`;
    const entry: Record<string, unknown> = { event: "agents", route };
    const answer = (status: number, body: unknown) => {
      log({ ...entry, status, outcome: status < 400 ? "done" : "rejected" });
      return Response.json(body, { status, headers: { "cache-control": "no-store" } });
    };
    const refuse = (status: number, code: string, reason: string) => {
      log({ ...entry, status, outcome: status >= 500 ? "failed" : "rejected", reason });
      return Response.json(
        { error: { code, message: reason } },
        { status, headers: { "cache-control": "no-store" } },
      );
    };

    let config: AgentsConfig;
    try {
      config = options.config();
    } catch (error) {
      if (error instanceof BridgeConfigError) {
        return refuse(500, "misconfigured", `bridge misconfigured: ${error.message}`);
      }
      throw error;
    }
    const secret = config.agentAdminSecret;
    if (!secret || secret.length < MIN_SECRET_LENGTH) {
      return refuse(
        500,
        "misconfigured",
        `bridge misconfigured: AGENT_ADMIN_SECRET is unset or shorter than ${MIN_SECRET_LENGTH} characters`,
      );
    }
    const registry = agentRegistry(options.board, config.registryChannel);
    const authorization = request.headers.get("authorization");
    const admin = () => {
      if (!isAdminBearer(secret, authorization)) {
        throw new Refusal(401, "unauthorized", "missing or wrong admin secret");
      }
    };
    const body = async <T extends z.ZodType>(schema: T): Promise<z.infer<T>> => {
      const bytes = new Uint8Array(await request.arrayBuffer());
      if (bytes.byteLength > MAX_BODY_BYTES) {
        throw new Refusal(413, "too_large", `a request body is at most ${MAX_BODY_BYTES} bytes`);
      }
      let value: unknown;
      try {
        value = JSON.parse(new TextDecoder().decode(bytes));
      } catch {
        throw new Refusal(400, "invalid_request", "the body is not JSON");
      }
      const parsed = schema.safeParse(value);
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        throw new Refusal(
          400,
          "invalid_request",
          `invalid ${issue?.path.join(".") || "body"}: ${issue?.message ?? "malformed"}`,
        );
      }
      return parsed.data;
    };
    const limit = (key: string) => {
      if (!attempts(key)) {
        throw new Refusal(429, "too_many_attempts", "too many attempts; wait a minute");
      }
    };
    const caller = clientAddress(request);

    try {
      if (route === "POST /pairing-codes") {
        admin();
        const input = await body(pairingCodeRequest);
        const { code, expiresAt } = createPairingCode(secret, input, now());
        entry.name = input.name;
        return answer(201, {
          code,
          name: input.name,
          roles: input.roles,
          expiresAt: new Date(expiresAt).toISOString(),
        });
      }
      if (route === "POST /pair") {
        limit(`pair:${caller}`);
        const input = await body(pairRequest);
        entry.name = input.name;
        limit(`pair-name:${input.name}`);
        const code = readPairingCode(secret, input.code, input.name, now());
        if (!code) {
          throw new Refusal(
            401,
            "invalid_code",
            "the pairing code is wrong, expired or was made for another machine name",
          );
        }
        const fingerprint = agentKeyFingerprint(input.publicKey);
        entry.fingerprint = fingerprint;
        if (await registry.key(fingerprint)) {
          throw new Refusal(409, "key_known", "this public key is already in the registry");
        }
        const earlier = (await registry.named(input.name)).filter(
          (known) => known.record.status === "active",
        );
        const paired = await registry.add(
          {
            name: input.name,
            roles: code.roles,
            publicKey: input.publicKey,
            pairedAt: new Date(now()).toISOString(),
          },
          `pairing-${input.name}-${code.use}`,
        );
        for (const replaced of earlier) {
          await registry.end(replaced, "replaced", new Date(now()));
        }
        return answer(201, agentViewOf(paired));
      }
      if (route === "POST /session") {
        limit(`session:${caller}`);
        const input = await body(sessionRequest);
        entry.fingerprint = input.fingerprint;
        fresh(input.timestamp);
        const known = await signedBy(registry, input.fingerprint, sessionChallenge(input), [
          input.signature,
        ]);
        entry.name = known.record.name;
        if (!known.record.roles.includes(input.role)) {
          throw new Refusal(403, "role_not_paired", `this machine is not paired as ${input.role}`);
        }
        const { token, expiresAt } = issueSessionToken(
          secret,
          { name: known.record.name, role: input.role, fingerprint: input.fingerprint },
          now(),
        );
        if (!known.lastSeen || now() - Date.parse(known.lastSeen) > SEEN_INTERVAL_MS) {
          await registry.seen(known, new Date(now()));
        }
        return answer(200, {
          token,
          expiresAt: new Date(expiresAt).toISOString(),
          name: known.record.name,
          role: input.role,
          fingerprint: input.fingerprint,
        });
      }
      if (route === "POST /rotate") {
        limit(`rotate:${caller}`);
        const input = await body(rotateRequest);
        entry.fingerprint = input.fingerprint;
        fresh(input.timestamp);
        const challenge = rotationChallenge(input);
        const known = await signedBy(registry, input.fingerprint, challenge, [input.signature]);
        entry.name = known.record.name;
        if (!verifyAgentSignature(input.publicKey, challenge, input.proof)) {
          throw new Refusal(401, "bad_signature", "the new key did not sign the rotation");
        }
        if (await registry.key(agentKeyFingerprint(input.publicKey))) {
          throw new Refusal(409, "key_known", "the new public key is already in the registry");
        }
        const rotated = await registry.add(
          {
            name: known.record.name,
            roles: known.record.roles,
            publicKey: input.publicKey,
            pairedAt: new Date(now()).toISOString(),
          },
          `rotation-${input.fingerprint}`,
        );
        await registry.end(known, "rotated", new Date(now()));
        return answer(201, agentViewOf(rotated));
      }
      if (route === "GET /") {
        const bearer = /^Bearer (\S+)$/.exec(authorization ?? "")?.[1] ?? "";
        const session = looksLikeSessionToken(bearer)
          ? readSessionToken(secret, bearer, now())
          : null;
        if (!(session && session !== "expired")) admin();
        return answer(200, { agents: (await registry.all()).map(agentViewOf) });
      }
      if (route === "POST /revoke") {
        admin();
        const input = await body(revokeRequest);
        entry.name = input.name;
        const active = (await registry.named(input.name)).filter(
          (known) => known.record.status === "active",
        );
        if (active.length === 0) {
          throw new Refusal(404, "not_found", `no active key is paired as ${input.name}`);
        }
        for (const known of active) await registry.end(known, "revoked", new Date(now()));
        return answer(200, {
          name: input.name,
          revoked: active.map((known) => known.record.fingerprint),
        });
      }
      throw new Refusal(404, "not_found", `no agents route ${route}`);
    } catch (error) {
      if (error instanceof Refusal) return refuse(error.status, error.code, error.message);
      if (error instanceof RegistryConflict) {
        return refuse(
          409,
          "already_used",
          "this pairing code or key was used already; ask for a new code",
        );
      }
      if (error instanceof BoardError) {
        return refuse(
          503,
          "registry_unavailable",
          `the agent registry on Board is unavailable (${error.status} ${error.code}); retry`,
        );
      }
      throw error;
    }
  };

  /** A signed request is accepted only near the bridge's clock, so a captured one soon expires. */
  function fresh(timestamp: number) {
    if (Math.abs(now() / 1000 - timestamp) > SIGNATURE_WINDOW_S) {
      throw new Refusal(
        401,
        "stale_signature",
        `the signed time is more than ${SIGNATURE_WINDOW_S} s from the bridge's clock; check this machine's clock`,
      );
    }
  }
}

/**
 * The active registry entry of `fingerprint` that signed `challenge`. The signature is checked
 * before the status, so only the key's holder learns that it was revoked.
 */
async function signedBy(
  registry: AgentRegistry,
  fingerprint: string,
  challenge: string,
  signatures: string[],
) {
  const known = await registry.key(fingerprint);
  if (!known) throw new Refusal(401, "unknown_key", "this key is not paired with the bridge");
  if (
    !signatures.every((signature) =>
      verifyAgentSignature(known.record.publicKey, challenge, signature),
    )
  ) {
    throw new Refusal(401, "bad_signature", "the signature does not match the paired key");
  }
  if (known.record.status !== "active") {
    throw new Refusal(
      401,
      "key_revoked",
      `this key was ${known.record.status}; pair the machine again`,
    );
  }
  return known;
}

/** The path below `/api/agents`, from the URL the caller sent or the rewrite's parameter. */
function agentsPath(url: URL): string {
  if (url.pathname.startsWith(`${AGENTS_ROUTE}/`)) {
    return `/${url.pathname.slice(AGENTS_ROUTE.length + 1).replace(/\/+$/, "")}`;
  }
  const rewritten = url.searchParams.get(AGENTS_PATH_PARAM);
  return `/${(rewritten ?? "").replace(/^\/+|\/+$/g, "")}`;
}

/** The caller's address as Vercel's edge reports it; only for counting attempts. */
function clientAddress(request: Request): string {
  return (
    request.headers.get("x-real-ip") ??
    request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ??
    "unknown"
  );
}

/** A per-instance sliding window: at most `max` attempts per key in any minute. */
function rateLimit(max: number, now: () => number): (key: string) => boolean {
  const seen = new Map<string, number[]>();
  return (key) => {
    const at = now();
    const recent = (seen.get(key) ?? []).filter((time) => at - time < 60_000);
    if (seen.size > 10_000) seen.clear();
    if (recent.length >= max) {
      seen.set(key, recent);
      return false;
    }
    recent.push(at);
    seen.set(key, recent);
    return true;
  };
}
