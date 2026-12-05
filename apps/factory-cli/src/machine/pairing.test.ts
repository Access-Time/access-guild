import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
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
} from "@access-guild/bridge/testing/board-gateway";
import type { AgentRole } from "@access-guild/contracts/agent-pairing";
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
  registryBearer,
  revokeAgent,
  rotateMachineKey,
  rotateThisMachineKey,
  settleInterruptedRotation,
  suggestedAgentName,
} from "./pairing.ts";
import { AGENT_KEY_FILE, STAGED_AGENT_KEY_FILE, storeAgentKey } from "./state.ts";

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

async function pairNew(name: string, roles: AgentRole[] = ["reviewer"]) {
  const { code } = await createPairingCode({ bridgeUrl, ...admin, name, roles });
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
    const listedWithOwnSession = await listAgents({ bridgeUrl, bearer: session.token });
    expect(listedWithOwnSession.map((entry) => entry.name)).toContain("rotating-box");

    const next = newAgentKey();
    const rotated = {
      ...(await rotateMachineKey({ bridgeUrl, pem: key.pem, next })),
      pem: next.pem,
    };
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

describe("rotating this machine's stored agent key", () => {
  const fingerprintIn = (path: string) => agentKeyOf(readFileSync(path, "utf8")).fingerprint;

  async function pairedStateDir(name: string) {
    const { key } = await pairNew(name);
    const stateDir = mkdtempSync(join(tmpdir(), "factory-rotate-"));
    storeAgentKey(stateDir, key.pem);
    return { key, stateDir, keyFile: join(stateDir, AGENT_KEY_FILE) };
  }

  it("puts the new key on disk before the bridge ends the old one, then swaps it in", async () => {
    const { key, stateDir, keyFile } = await pairedStateDir("swap-box");
    const stagedAtCall: string[] = [];
    const watching: typeof fetch = async (input, init) => {
      const staged = join(stateDir, STAGED_AGENT_KEY_FILE);
      if (existsSync(staged)) stagedAtCall.push(fingerprintIn(staged));
      return fetch(input, init);
    };

    const { agent, previous } = await rotateThisMachineKey({
      bridgeUrl,
      stateDir,
      fetch: watching,
    });

    expect(previous).toBe(key.fingerprint);
    expect(stagedAtCall).toEqual([agent.fingerprint]);
    expect(fingerprintIn(keyFile)).toBe(agent.fingerprint);
    expect(statSync(keyFile).mode & 0o777).toBe(0o400);
    expect(existsSync(join(stateDir, STAGED_AGENT_KEY_FILE))).toBe(false);
  });

  it("keeps the old key and leaves no new one when the bridge refuses", async () => {
    const { key, stateDir, keyFile } = await pairedStateDir("refused-box");
    await revokeAgent({ bridgeUrl, ...admin, name: "refused-box" });

    await expect(rotateThisMachineKey({ bridgeUrl, stateDir })).rejects.toBeInstanceOf(
      PairingFailed,
    );

    expect(readFileSync(keyFile, "utf8")).toBe(key.pem.endsWith("\n") ? key.pem : `${key.pem}\n`);
    expect(existsSync(join(stateDir, STAGED_AGENT_KEY_FILE))).toBe(false);
  });

  it("keeps the new key when the bridge rotated but its answer was lost, and adopts it on the next run", async () => {
    const { key, stateDir, keyFile } = await pairedStateDir("lost-answer-box");
    const answerLost: typeof fetch = async (input, init) => {
      await fetch(input, init);
      throw new Error("socket hang up");
    };

    await expect(
      rotateThisMachineKey({ bridgeUrl, stateDir, fetch: answerLost }),
    ).rejects.toMatchObject({ code: "rotation_unconfirmed" });
    const staged = join(stateDir, STAGED_AGENT_KEY_FILE);
    expect(fingerprintIn(keyFile)).toBe(key.fingerprint);
    expect(existsSync(staged)).toBe(true);
    const stagedFingerprint = fingerprintIn(staged);

    await expect(settleInterruptedRotation({ bridgeUrl, stateDir })).resolves.toEqual({
      kind: "adopted",
      fingerprint: stagedFingerprint,
    });
    expect(fingerprintIn(keyFile)).toBe(stagedFingerprint);
    expect(existsSync(staged)).toBe(false);
  });

  it("keeps the new key when the bridge added it but then answered 503, and adopts it", async () => {
    const { key, stateDir, keyFile } = await pairedStateDir("ended-late-box");
    const addedThenFailed: typeof fetch = async (input, init) => {
      await fetch(input, init);
      return Response.json(
        { error: { code: "unavailable", message: "ending the old key failed" } },
        { status: 503 },
      );
    };

    await expect(
      rotateThisMachineKey({ bridgeUrl, stateDir, fetch: addedThenFailed }),
    ).rejects.toMatchObject({ code: "rotation_unconfirmed" });
    const staged = join(stateDir, STAGED_AGENT_KEY_FILE);
    expect(fingerprintIn(keyFile)).toBe(key.fingerprint);
    const stagedFingerprint = fingerprintIn(staged);

    await expect(settleInterruptedRotation({ bridgeUrl, stateDir })).resolves.toEqual({
      kind: "adopted",
      fingerprint: stagedFingerprint,
    });
    expect(fingerprintIn(keyFile)).toBe(stagedFingerprint);
  });

  it("adopts a staged key the bridge knows even when it pairs none of this machine's roles", async () => {
    const { stateDir, keyFile } = await pairedStateDir("other-roles-box");
    const answerLost: typeof fetch = async (input, init) => {
      await fetch(input, init);
      throw new Error("socket hang up");
    };
    await expect(
      rotateThisMachineKey({ bridgeUrl, stateDir, fetch: answerLost }),
    ).rejects.toMatchObject({ code: "rotation_unconfirmed" });
    const stagedFingerprint = fingerprintIn(join(stateDir, STAGED_AGENT_KEY_FILE));
    const roleNotPaired: typeof fetch = async (input, init) => {
      await fetch(input, init);
      return Response.json(
        { error: { code: "role_not_paired", message: "this machine is not paired as reviewer" } },
        { status: 403 },
      );
    };

    await expect(
      settleInterruptedRotation({ bridgeUrl, stateDir, fetch: roleNotPaired }),
    ).resolves.toEqual({ kind: "adopted", fingerprint: stagedFingerprint });
    expect(fingerprintIn(keyFile)).toBe(stagedFingerprint);
  });

  it.each([
    ["empty", () => ""],
    ["truncated", (pem: string) => pem.slice(0, 40)],
  ])("discards a staged key that is %s, says so and rotates again", async (kind, damage) => {
    const { key, stateDir, keyFile } = await pairedStateDir(`damaged-box-${kind}`);
    const staged = join(stateDir, STAGED_AGENT_KEY_FILE);
    writeFileSync(staged, damage(newAgentKey().pem), { mode: 0o600 });

    const settled = await settleInterruptedRotation({ bridgeUrl, stateDir });

    expect(settled).toMatchObject({ kind: "discarded", reason: expect.stringMatching(/damaged/) });
    expect(existsSync(staged)).toBe(false);
    expect(fingerprintIn(keyFile)).toBe(key.fingerprint);
    const { agent } = await rotateThisMachineKey({ bridgeUrl, stateDir });
    expect(fingerprintIn(keyFile)).toBe(agent.fingerprint);
  });

  it("discards a staged key the bridge never accepted", async () => {
    const { key, stateDir, keyFile } = await pairedStateDir("never-sent-box");
    const unreachable: typeof fetch = async () => {
      throw new Error("connect ECONNREFUSED");
    };
    await expect(
      rotateThisMachineKey({ bridgeUrl, stateDir, fetch: unreachable }),
    ).rejects.toMatchObject({ code: "rotation_unconfirmed" });

    await expect(settleInterruptedRotation({ bridgeUrl, stateDir })).resolves.toMatchObject({
      kind: "discarded",
    });

    expect(fingerprintIn(keyFile)).toBe(key.fingerprint);
    expect(existsSync(join(stateDir, STAGED_AGENT_KEY_FILE))).toBe(false);
  });
});

describe("the bearer for the agent registry", () => {
  const notAsked = () => {
    throw new Error("The machine's settings were read.");
  };

  it("uses the admin secret file when there is one", async () => {
    const dir = mkdtempSync(join(tmpdir(), "factory-bearer-"));
    const adminFile = join(dir, "admin-secret");
    writeFileSync(adminFile, `${GATEWAY_ADMIN_SECRET}\n`, { mode: 0o600 });

    const bearer = await registryBearer({
      bridgeUrl,
      adminSecretFile: undefined,
      defaultAdminSecretFile: adminFile,
      machine: notAsked,
    });

    expect(bearer).toBe(GATEWAY_ADMIN_SECRET);
  });

  it("uses this machine's own session without an admin secret file", async () => {
    const { key } = await pairNew("bearer-box");
    const stateDir = mkdtempSync(join(tmpdir(), "factory-bearer-"));
    storeAgentKey(stateDir, key.pem);

    const bearer = await registryBearer({
      bridgeUrl,
      adminSecretFile: undefined,
      defaultAdminSecretFile: join(stateDir, "no-admin-secret"),
      machine: () => ({ FACTORY_STATE_DIR: stateDir }),
    });

    const listed = await listAgents({ bridgeUrl, bearer });
    expect(listed.map((entry) => entry.name)).toContain("bearer-box");
  });

  it("uses a session of any role the machine is paired for", async () => {
    const { key } = await pairNew("explainer-box", ["explainer"]);
    const stateDir = mkdtempSync(join(tmpdir(), "factory-bearer-"));
    storeAgentKey(stateDir, key.pem);

    const bearer = await registryBearer({
      bridgeUrl,
      adminSecretFile: undefined,
      defaultAdminSecretFile: join(stateDir, "no-admin-secret"),
      machine: () => ({ FACTORY_STATE_DIR: stateDir }),
    });

    const listed = await listAgents({ bridgeUrl, bearer });
    expect(listed.map((entry) => entry.name)).toContain("explainer-box");
  });

  it("refuses an unpaired machine without an admin secret file, naming the file", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "factory-bearer-"));
    const adminFile = join(stateDir, "no-admin-secret");

    await expect(
      registryBearer({
        bridgeUrl,
        adminSecretFile: undefined,
        defaultAdminSecretFile: adminFile,
        machine: () => ({ FACTORY_STATE_DIR: stateDir }),
      }),
    ).rejects.toThrow(`No admin secret at ${adminFile}`);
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
