import { generateKeyPairSync, type KeyObject, randomBytes, sign } from "node:crypto";
import {
  type AgentRole,
  agentKeyFingerprint,
  rotationChallenge,
  sessionChallenge,
} from "@access-guild/contracts/agent-pairing";
import { type Board, board } from "@vercel/board";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { REGISTRY_PROFILE } from "./agent-registry.ts";
import { createAgentsHandler } from "./agents.ts";
import {
  type BoardGateway,
  GATEWAY_ACCESS_KEY,
  GATEWAY_ADMIN_SECRET,
  startBoardGateway,
} from "./test-support/board-gateway.ts";
import { BRIDGE_PRINCIPAL, REGISTRY_CHANNEL } from "./test-support/bridge-board.ts";

const ADMIN = `Bearer ${GATEWAY_ADMIN_SECRET}`;

let gateway: BoardGateway;
/** The bridge deployment's own handle on the local board, as `vercel-board.ts` makes it. */
let deployment: Board;
/** The clock of `handler()`; the served routes use the real one. */
let clock: number;
let logs: Record<string, unknown>[];

beforeEach(async () => {
  gateway = await startBoardGateway();
  deployment = board();
  clock = Date.now();
  logs = [];
});

afterEach(async () => {
  await gateway.close();
});

/** The agent pairing routes with a clock of the test's, over the same registry as the served ones. */
function handler(attemptsPerMinute = 100) {
  const routes = createAgentsHandler({
    config: () => ({ agentAdminSecret: GATEWAY_ADMIN_SECRET, registryChannel: REGISTRY_CHANNEL }),
    board: deployment.as(REGISTRY_PROFILE, { can: `${REGISTRY_CHANNEL}=read,post,label` }),
    log: (entry) => logs.push(entry),
    now: () => clock,
    attemptsPerMinute,
  });
  return (method: string, path: string, body?: unknown, authorization?: string) =>
    routes(
      new Request(`https://bridge.test/api/agents${path}`, {
        method,
        headers: {
          "content-type": "application/json",
          ...(authorization ? { authorization } : {}),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );
}

/** A machine's Ed25519 key pair, as `pnpm factory setup` makes it. */
function machineKey() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const raw = publicKey.export({ format: "jwk" }).x as string;
  return { publicKey: raw, privateKey, fingerprint: agentKeyFingerprint(raw) };
}
type MachineKey = ReturnType<typeof machineKey>;

const signed = (privateKey: KeyObject, text: string) =>
  sign(null, Buffer.from(text), privateKey).toString("base64url");

async function json<T = Record<string, unknown>>(response: Response): Promise<T> {
  return (await response.json()) as T;
}

type Call = ReturnType<typeof handler>;

async function pairingCode(call: Call, name: string, roles: AgentRole[] = ["reviewer"]) {
  const response = await call("POST", "/pairing-codes", { name, roles }, ADMIN);
  expect(response.status).toBe(201);
  return (await json<{ code: string; expiresAt: string }>(response)).code;
}

async function paired(call: Call, name: string, key = machineKey()) {
  const code = await pairingCode(call, name);
  const response = await call("POST", "/pair", { code, name, publicKey: key.publicKey });
  expect(response.status).toBe(201);
  return key;
}

function sessionBody(key: MachineKey, timestamp = Math.floor(clock / 1000)) {
  const input = {
    fingerprint: key.fingerprint,
    role: "reviewer" as const,
    timestamp,
    nonce: randomBytes(16).toString("base64url"),
  };
  return { ...input, signature: signed(key.privateKey, sessionChallenge(input)) };
}

async function session(call: Call, key: MachineKey) {
  return call("POST", "/session", sessionBody(key));
}

async function token(call: Call, key: MachineKey): Promise<string> {
  const response = await session(call, key);
  expect(response.status).toBe(200);
  return (await json<{ token: string }>(response)).token;
}

const me = (bearer: string) =>
  fetch(`${gateway.url}/me`, { headers: { authorization: `Bearer ${bearer}` } });

describe("agent pairing", () => {
  it("pairs a machine with a code the admin made; its session token works the Board gateway as the reviewer", async () => {
    const call = handler();
    const code = await pairingCode(call, "laptop");
    expect(code).toMatch(/^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/);
    const key = machineKey();

    const pairing = await call("POST", "/pair", {
      code: code.toLowerCase().replaceAll("-", " "),
      name: "laptop",
      publicKey: key.publicKey,
    });

    expect(pairing.status).toBe(201);
    expect(await json(pairing)).toMatchObject({
      name: "laptop",
      roles: ["reviewer"],
      fingerprint: key.fingerprint,
      status: "active",
    });
    const issued = await session(call, key);
    expect(issued.status).toBe(200);
    const answer = await json<{ token: string; expiresAt: string; name: string }>(issued);
    expect(answer.name).toBe("laptop");
    // Fifteen minutes, counted in whole seconds.
    expect(Date.parse(answer.expiresAt) - clock).toBeGreaterThan(15 * 60_000 - 1000);
    expect(Date.parse(answer.expiresAt) - clock).toBeLessThanOrEqual(15 * 60_000);

    const identity = await me(answer.token);
    expect(identity.status).toBe(200);
    expect(await json(identity)).toMatchObject({ actor: `${BRIDGE_PRINCIPAL}+reviewer` });
    expect(gateway.logs.at(-1)).toMatchObject({ route: "GET /me", agent: "laptop" });
    // The record is the bridge's own, written as its registry actor.
    const { threads } = await gateway.board.team.threads({ channel: REGISTRY_CHANNEL });
    expect(threads.map(({ message }) => message.by.actor)).toEqual([
      `${BRIDGE_PRINCIPAL}+registry`,
    ]);
    // Neither the admin secret, the code nor the token is ever logged.
    const logged = JSON.stringify([...logs, ...gateway.logs]);
    for (const secret of [GATEWAY_ADMIN_SECRET, code, answer.token]) {
      expect(logged).not.toContain(secret);
    }
  });

  it("serves the same exchange over HTTP, beside the Board gateway", async () => {
    const code = (await (
      await fetch(`${gateway.agentsUrl}/pairing-codes`, {
        method: "POST",
        headers: { authorization: ADMIN, "content-type": "application/json" },
        body: JSON.stringify({ name: "server", roles: ["reviewer"] }),
      })
    ).json()) as { code: string };
    const key = machineKey();

    const pairing = await fetch(`${gateway.agentsUrl}/pair`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: code.code, name: "server", publicKey: key.publicKey }),
    });

    expect(pairing.status).toBe(201);
  });

  it("makes codes only for the admin secret", async () => {
    const call = handler();
    for (const authorization of [
      undefined,
      "Bearer wrong-admin-secret-0123456789abcdef",
      ADMIN.slice(0, -1),
    ]) {
      const response = await call(
        "POST",
        "/pairing-codes",
        { name: "laptop", roles: ["reviewer"] },
        authorization,
      );
      expect(response.status).toBe(401);
    }
    const unknownRole = await call(
      "POST",
      "/pairing-codes",
      { name: "laptop", roles: ["publisher"] },
      ADMIN,
    );
    expect(unknownRole.status).toBe(400);
  });

  it("refuses every route while AGENT_ADMIN_SECRET is unset or short, naming it", async () => {
    for (const secret of [undefined, "short"]) {
      const routes = createAgentsHandler({
        config: () => ({
          registryChannel: REGISTRY_CHANNEL,
          ...(secret ? { agentAdminSecret: secret } : {}),
        }),
        board: deployment.as(REGISTRY_PROFILE),
        log: () => {},
      });
      const response = await routes(
        new Request("https://bridge.test/api/agents/pair", { method: "POST", body: "{}" }),
      );
      expect(response.status).toBe(500);
      expect(JSON.stringify(await response.json())).toMatch(/AGENT_ADMIN_SECRET/);
    }
  });

  it("takes a code once, only for the name it was made for", async () => {
    const call = handler();
    const code = await pairingCode(call, "laptop");

    const otherName = await call("POST", "/pair", {
      code,
      name: "desktop",
      publicKey: machineKey().publicKey,
    });
    expect(otherName.status).toBe(401);
    const first = await call("POST", "/pair", {
      code,
      name: "laptop",
      publicKey: machineKey().publicKey,
    });
    expect(first.status).toBe(201);
    const again = await call("POST", "/pair", {
      code,
      name: "laptop",
      publicKey: machineKey().publicKey,
    });
    expect(again.status).toBe(409);
    expect((await json<{ error: { code: string } }>(again)).error.code).toBe("already_used");
  });

  it("refuses an expired or altered code", async () => {
    const call = handler();
    const code = await pairingCode(call, "laptop");
    const altered = `${code.slice(0, -1)}${code.endsWith("0") ? "1" : "0"}`;
    expect(
      (
        await call("POST", "/pair", {
          code: altered,
          name: "laptop",
          publicKey: machineKey().publicKey,
        })
      ).status,
    ).toBe(401);

    clock += 10 * 60_000;
    const expired = await call("POST", "/pair", {
      code,
      name: "laptop",
      publicKey: machineKey().publicKey,
    });

    expect(expired.status).toBe(401);
    expect((await json<{ error: { code: string } }>(expired)).error.code).toBe("invalid_code");
  });

  it("refuses a key that is already paired", async () => {
    const call = handler();
    const key = await paired(call, "laptop");
    const code = await pairingCode(call, "desktop");

    const response = await call("POST", "/pair", {
      code,
      name: "desktop",
      publicKey: key.publicKey,
    });

    expect(response.status).toBe(409);
  });

  it("replaces a machine's key when the same name pairs again", async () => {
    const call = handler();
    const old = await paired(call, "laptop");
    const current = await paired(call, "laptop");

    const refused = await session(call, old);
    expect(refused.status).toBe(401);
    expect(await json(refused)).toMatchObject({
      error: { code: "key_revoked", message: expect.stringContaining("replaced") },
    });
    expect((await session(call, current)).status).toBe(200);
  });

  it("refuses unknown keys, wrong signatures and signatures far from the bridge's clock", async () => {
    const call = handler();
    const key = await paired(call, "laptop");
    const stranger = machineKey();

    expect((await session(call, stranger)).status).toBe(401);
    const forged = { ...sessionBody(key), signature: sessionBody(stranger).signature };
    expect((await call("POST", "/session", forged)).status).toBe(401);
    const stale = await call("POST", "/session", sessionBody(key, Math.floor(clock / 1000) - 300));
    expect(stale.status).toBe(401);
    expect((await json<{ error: { code: string } }>(stale)).error.code).toBe("stale_signature");
  });

  it("revokes a machine with the admin secret: no new session token, and a token's life is its limit", async () => {
    const call = handler();
    const key = await paired(call, "laptop");
    const before = await token(call, key);

    expect((await call("POST", "/revoke", { name: "laptop" })).status).toBe(401);
    const revoked = await call("POST", "/revoke", { name: "laptop" }, ADMIN);
    expect(revoked.status).toBe(200);
    expect(await json(revoked)).toEqual({ name: "laptop", revoked: [key.fingerprint] });

    const refused = await session(call, key);
    expect(refused.status).toBe(401);
    expect((await json<{ error: { code: string } }>(refused)).error.code).toBe("key_revoked");
    // A token issued before revocation lasts until it expires, at most 15 minutes.
    expect((await me(before)).status).toBe(200);
    expect((await call("POST", "/revoke", { name: "laptop" }, ADMIN)).status).toBe(404);
  });

  it("answers an expired session token with session_expired, so the agent renews it", async () => {
    const call = handler();
    const key = await paired(call, "laptop");
    clock -= 16 * 60_000;
    const old = await token(call, key);

    const response = await me(old);

    expect(response.status).toBe(401);
    expect((await json<{ error: { code: string } }>(response)).error.code).toBe("session_expired");
    const tampered = `${old.slice(0, -3)}${old.endsWith("AAA") ? "BBB" : "AAA"}`;
    expect((await json<{ error: { code: string } }>(await me(tampered))).error.code).toBe(
      "unauthorized",
    );
  });

  it("rotates a machine's key: the old key signs the new one, and only the new one gets sessions", async () => {
    const call = handler();
    const old = await paired(call, "laptop");
    const next = machineKey();
    const input = {
      fingerprint: old.fingerprint,
      publicKey: next.publicKey,
      timestamp: Math.floor(clock / 1000),
      nonce: randomBytes(16).toString("base64url"),
    };
    const challenge = rotationChallenge(input);

    const unproven = await call("POST", "/rotate", {
      ...input,
      signature: signed(old.privateKey, challenge),
      proof: signed(machineKey().privateKey, challenge),
    });
    expect(unproven.status).toBe(401);
    const rotated = await call("POST", "/rotate", {
      ...input,
      signature: signed(old.privateKey, challenge),
      proof: signed(next.privateKey, challenge),
    });

    expect(rotated.status).toBe(201);
    expect(await json(rotated)).toMatchObject({
      name: "laptop",
      fingerprint: next.fingerprint,
      roles: ["reviewer"],
    });
    expect((await session(call, old)).status).toBe(401);
    expect((await session(call, next)).status).toBe(200);
    const listed = await json<{ agents: { fingerprint: string; status: string }[] }>(
      await call("GET", "", undefined, ADMIN),
    );
    expect(listed.agents.map(({ fingerprint, status }) => [fingerprint, status])).toEqual([
      [old.fingerprint, "rotated"],
      [next.fingerprint, "active"],
    ]);
  });

  it("trusts only records its own registry actor wrote", async () => {
    const call = handler();
    const forger = machineKey();
    const record = (actorKey: MachineKey) =>
      [
        "Agent intruder (reviewer)",
        "",
        "```agent-record",
        JSON.stringify({
          schema: "agent-record/v1",
          name: "intruder",
          roles: ["reviewer"],
          publicKey: actorKey.publicKey,
          fingerprint: actorKey.fingerprint,
          pairedAt: new Date(clock).toISOString(),
          status: "active",
        }),
        "```",
      ].join("\n");
    const labels = {
      kind: "agent",
      name: "intruder",
      fingerprint: forger.fingerprint,
      status: "active",
    };
    // Another profile of the bridge's own principal, and the board's own code.
    await deployment.as("github-bridge").post(REGISTRY_CHANNEL, { text: record(forger), labels });
    await gateway.board.team
      .as("impostor")
      .post(REGISTRY_CHANNEL, { text: record(forger), labels });

    const refused = await session(call, forger);

    expect(refused.status).toBe(401);
    expect((await json<{ error: { code: string } }>(refused)).error.code).toBe("unknown_key");
    const listed = await json<{ agents: unknown[] }>(await call("GET", "", undefined, ADMIN));
    expect(listed.agents).toEqual([]);
  });

  it("lists machines for the admin secret or a session token, never for anyone else", async () => {
    const call = handler();
    const key = await paired(call, "laptop");
    const bearer = await token(call, key);

    expect((await call("GET", "")).status).toBe(401);
    const listed = await call("GET", "", undefined, `Bearer ${bearer}`);
    expect(listed.status).toBe(200);
    expect((await json<{ agents: unknown[] }>(listed)).agents).toEqual([
      expect.objectContaining({
        name: "laptop",
        fingerprint: key.fingerprint,
        status: "active",
        lastSeen: expect.any(String),
      }),
    ]);
  });

  it("refuses large bodies and too many attempts", async () => {
    const call = handler(3);
    const large = await call("POST", "/pair", {
      code: "x".repeat(5000),
      name: "laptop",
      publicKey: "",
    });
    expect(large.status).toBe(413);
    const statuses: number[] = [];
    for (let attempt = 0; attempt < 3; attempt++) {
      statuses.push(
        (
          await call("POST", "/pair", {
            code: "AAAA-AAAA-AAAA",
            name: "laptop",
            publicKey: machineKey().publicKey,
          })
        ).status,
      );
    }
    expect(statuses).toEqual([401, 401, 429]);
  });

  it("still accepts the legacy reviewer access key at the Board gateway", async () => {
    const response = await me(GATEWAY_ACCESS_KEY);

    expect(response.status).toBe(200);
    expect(gateway.logs.at(-1)).toMatchObject({ agent: "legacy" });
  });
});
