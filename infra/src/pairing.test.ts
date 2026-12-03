import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AgentSessionRefused,
  agentKeyOf,
  requestSession,
} from "@access-guild/agent-runtime/agent-session";
import {
  type BoardGateway,
  GATEWAY_ADMIN_SECRET,
  startBoardGateway,
} from "@access-guild/github/board-gateway";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agentsTable,
  createPairingCode,
  listAgents,
  newAgentKey,
  PairingFailed,
  pairingAdvice,
  pairMachine,
  readAdminSecret,
  revokeAgent,
  rotateMachineKey,
  suggestedAgentName,
} from "./pairing.ts";

/**
 * The operator's pairing client against the bridge's real agent routes, served over HTTP in front
 * of a local Board as in the gateway harness. It proves the client and the routes agree; it does
 * not prove the hosted bridge or hosted Board.
 */
let gateway: BoardGateway;
let bridgeUrl: string;

beforeAll(async () => {
  gateway = await startBoardGateway();
  bridgeUrl = new URL(gateway.agentsUrl).origin;
}, 60_000);

afterAll(async () => {
  await gateway?.close();
});

const admin = { adminSecret: GATEWAY_ADMIN_SECRET };

async function pairNew(name: string) {
  const { code } = await createPairingCode({ bridgeUrl, ...admin, name, roles: ["reviewer"] });
  const key = newAgentKey();
  const agent = await pairMachine({ bridgeUrl, code, name, publicKey: key.publicKey });
  return { key, agent, code };
}

describe("operator pairing client against the bridge's agent routes", () => {
  it("pairs a machine, lists it, rotates its key and revokes it", async () => {
    const { key, agent } = await pairNew("rotating-box");
    expect(agent).toMatchObject({ name: "rotating-box", roles: ["reviewer"], status: "active" });
    expect(agent.fingerprint).toBe(key.fingerprint);

    const session = await requestSession({
      bridgeUrl,
      key: agentKeyOf(key.pem),
      role: "reviewer",
    });
    expect(session.name).toBe("rotating-box");
    // A paired machine may read the registry with its own session.
    const seen = await listAgents({ bridgeUrl, bearer: session.token });
    expect(seen.map((entry) => entry.name)).toContain("rotating-box");

    const rotated = await rotateMachineKey({ bridgeUrl, pem: key.pem });
    expect(rotated.previous).toBe(key.fingerprint);
    expect(rotated.agent.fingerprint).not.toBe(key.fingerprint);
    await expect(
      requestSession({ bridgeUrl, key: agentKeyOf(key.pem), role: "reviewer" }),
    ).rejects.toBeInstanceOf(AgentSessionRefused);
    await expect(
      requestSession({ bridgeUrl, key: agentKeyOf(rotated.pem), role: "reviewer" }),
    ).resolves.toMatchObject({ fingerprint: rotated.agent.fingerprint });

    const { revoked } = await revokeAgent({ bridgeUrl, ...admin, name: "rotating-box" });
    expect(revoked).toEqual([rotated.agent.fingerprint]);
    await expect(
      requestSession({ bridgeUrl, key: agentKeyOf(rotated.pem), role: "reviewer" }),
    ).rejects.toMatchObject({ code: "key_revoked" });

    const statuses = (await listAgents({ bridgeUrl, bearer: GATEWAY_ADMIN_SECRET }))
      .filter((entry) => entry.name === "rotating-box")
      .map((entry) => [entry.fingerprint, entry.status]);
    expect(statuses).toEqual(
      expect.arrayContaining([
        [key.fingerprint, "rotated"],
        [rotated.agent.fingerprint, "revoked"],
      ]),
    );
  });

  it("refuses a used code, a code for another name and a wrong admin secret", async () => {
    const { code } = await pairNew("once-box");
    await expect(
      pairMachine({ bridgeUrl, code, name: "once-box", publicKey: newAgentKey().publicKey }),
    ).rejects.toMatchObject({ status: 409, code: "already_used" });

    const other = await createPairingCode({
      bridgeUrl,
      ...admin,
      name: "box-a",
      roles: ["reviewer"],
    });
    const refusal = await pairMachine({
      bridgeUrl,
      code: other.code,
      name: "box-b",
      publicKey: newAgentKey().publicKey,
    }).catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(PairingFailed);
    expect(pairingAdvice(refusal as PairingFailed, "box-b")).toContain(
      "pnpm factory pair create --name box-b --agents reviewer",
    );

    await expect(
      createPairingCode({
        bridgeUrl,
        adminSecret: "x".repeat(40),
        name: "box-c",
        roles: ["reviewer"],
      }),
    ).rejects.toMatchObject({ status: 401, code: "unauthorized" });
  });

  it("names a bridge without agent pairing, and one that does not answer", async () => {
    const empty = (async () => new Response("Not Found", { status: 404 })) as typeof fetch;
    await expect(listAgents({ bridgeUrl, bearer: "x", fetch: empty })).rejects.toMatchObject({
      code: "no_route",
    });
    await expect(
      listAgents({ bridgeUrl: "http://127.0.0.1:9", bearer: "x" }),
    ).rejects.toMatchObject({ code: "unreachable" });
  });
});

describe("operator pairing helpers", () => {
  it("reads the admin secret only from a private file of usable length, never echoing it", () => {
    const dir = mkdtempSync(join(tmpdir(), "factory-admin-"));
    const secret = "s".repeat(40);
    const good = join(dir, "good");
    writeFileSync(good, `${secret}\n`, { mode: 0o600 });
    expect(readAdminSecret(good)).toBe(secret);

    const open = join(dir, "open");
    writeFileSync(open, secret, { mode: 0o644 });
    expect(() => readAdminSecret(open)).toThrow(/chmod 600/);

    const short = join(dir, "short");
    writeFileSync(short, "short", { mode: 0o600 });
    expect(() => readAdminSecret(short)).toThrow(/shorter than 32/);
    expect(() => readAdminSecret(join(dir, "missing"))).toThrow(/AGENT_ADMIN_SECRET/);
  });

  it("suggests a registry name from the host name", () => {
    expect(suggestedAgentName("Bogdans-MacBook-Pro.local")).toBe("bogdans-macbook-pro");
    expect(suggestedAgentName("build_01")).toBe("build-01");
    expect(suggestedAgentName("---")).toBe("factory");
  });

  it("shows the registry as a table", () => {
    const table = agentsTable([
      {
        name: "reviewer-box",
        roles: ["reviewer"],
        fingerprint: "0123456789abcdef",
        pairedAt: "2026-12-03T10:00:00.000Z",
        status: "active",
        lastSeen: "2026-12-03T10:05:00.000Z",
      },
    ]);
    expect(table.split("\n")).toEqual([
      "NAME          ROLES     KEY               STATUS  PAIRED            LAST SEEN",
      "reviewer-box  reviewer  0123456789abcdef  active  2026-12-03 10:00  2026-12-03 10:05",
    ]);
  });
});
