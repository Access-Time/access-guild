import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentKeyFingerprint } from "@access-guild/contracts/agent-pairing";
import { beforeEach, describe, expect, it } from "vitest";
import { type SetupAnswers, type SetupDeps, setup } from "./setup.ts";
import { AGENT_KEY_FILE, BRIDGE_KEY_FILE, type HostUser, readComposeSettings } from "./state.ts";

const mac: HostUser = { platform: "darwin", uid: 501, gid: 20 };
const ENDPOINT = "http://host.docker.internal:8317/v1";
const BRIDGE = "https://bridge.example.test";
const PROJECT = "prj_bridge123";
const PRINCIPAL = `vercel:project:${PROJECT}:production`;
const MODEL_KEY = "issued-model-key-0123456789";
const PAIRING_CODE = "7K3M-9QXA-2B4C";
const MADE_CODE = "MADE-HERE-0001";
const ADMIN_SECRET = "operator-admin-secret-0123456789-abcdef";
const SESSION = "session-token-header.payload.signature";

let root: string;
let envFile: string;
let stateDir: string;
let keyFile: string;
let adminSecretFile: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "factory-setup-"));
  envFile = join(root, ".env");
  stateDir = join(root, ".state");
  keyFile = join(root, "issued-key");
  writeFileSync(keyFile, `${MODEL_KEY}\n`, { mode: 0o400 });
  adminSecretFile = join(root, "admin-secret");
  writeFileSync(adminSecretFile, `${ADMIN_SECRET}\n`, { mode: 0o600 });
});

/** The bridge's legacy reviewer access key as setup generated it, or "" when there is none. */
const bridgeKey = () => {
  const path = join(stateDir, BRIDGE_KEY_FILE);
  return existsSync(path) ? readFileSync(path, "utf8").trim() : "";
};
/** This machine's agent key as setup stored it. */
const agentKey = () => readFileSync(join(stateDir, AGENT_KEY_FILE), "utf8");

interface Endpoints {
  /** The model endpoint's `/models` answer without a key, and with the right key. */
  models?: { anonymous: number; withKey: number } | "down";
  /** The bridge gateway's `/me` answers, one per check, as status and actor or error reason. */
  gateway?: ({ status: 200; actor: string } | { status: number; reason: string } | "down")[];
}

interface Registry {
  /** The public keys the fake registry paired, by name. */
  paired: Map<string, string>;
  /** The codes it accepts, with the name each was made for. */
  codes: Map<string, string>;
}

/** A fake network: the model endpoint as seen from the host, and the bridge's Board gateway. */
function network(endpoints: Endpoints) {
  const requests: { url: string; authorization: string | null; body?: string }[] = [];
  const registry: Registry = {
    paired: new Map(),
    codes: new Map([[PAIRING_CODE, "reviewer-box"]]),
  };
  const gateway = [...(endpoints.gateway ?? [{ status: 200, actor: `${PRINCIPAL}+reviewer` }])];
  const doFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const authorization = new Headers(init?.headers).get("authorization");
    const body = typeof init?.body === "string" ? init.body : undefined;
    requests.push({ url, authorization, ...(body ? { body } : {}) });
    const input_ = body ? (JSON.parse(body) as Record<string, string>) : {};
    if (url === "http://127.0.0.1:8317/v1/models") {
      const models = endpoints.models ?? { anonymous: 401, withKey: 200 };
      if (models === "down") throw new TypeError("fetch failed");
      const status = authorization === `Bearer ${MODEL_KEY}` ? models.withKey : models.anonymous;
      return new Response("{}", { status });
    }
    if (url === `${BRIDGE}/api/agents/pairing-codes`) {
      if (authorization !== `Bearer ${ADMIN_SECRET}`) {
        return Response.json(
          { error: { code: "unauthorized", message: "wrong" } },
          { status: 401 },
        );
      }
      registry.codes.set(MADE_CODE, input_.name ?? "");
      return Response.json(
        {
          code: MADE_CODE,
          name: input_.name,
          roles: input_.roles,
          expiresAt: "2026-12-03T10:10:00.000Z",
        },
        { status: 201 },
      );
    }
    if (url === `${BRIDGE}/api/agents/pair`) {
      const name = input_.name ?? "";
      if (registry.codes.get(input_.code ?? "") !== name) {
        return Response.json(
          {
            error: { code: "invalid_code", message: "the pairing code is not valid for this name" },
          },
          { status: 401 },
        );
      }
      registry.codes.delete(input_.code ?? "");
      registry.paired.set(name, input_.publicKey ?? "");
      return Response.json(
        {
          name,
          roles: ["reviewer"],
          fingerprint: agentKeyFingerprint(input_.publicKey ?? ""),
          pairedAt: "2026-12-03T10:00:00.000Z",
          status: "active",
        },
        { status: 201 },
      );
    }
    if (url === `${BRIDGE}/api/agents/session`) {
      const name = [...registry.paired].find(
        ([, key]) => agentKeyFingerprint(key) === input_.fingerprint,
      )?.[0];
      if (!name) {
        return Response.json(
          { error: { code: "key_revoked", message: "this key was revoked" } },
          { status: 401 },
        );
      }
      return Response.json({
        token: SESSION,
        expiresAt: "2026-12-03T10:15:00.000Z",
        name,
        role: "reviewer",
        fingerprint: input_.fingerprint,
      });
    }
    if (url === `${BRIDGE}/api/board-gateway/me`) {
      const answer = gateway.length > 1 ? gateway.shift() : gateway[0];
      if (!answer || answer === "down") throw new TypeError("fetch failed");
      const legacy = bridgeKey();
      if (
        authorization !== `Bearer ${SESSION}` &&
        !(legacy && authorization === `Bearer ${legacy}`)
      ) {
        return Response.json({ error: { code: "unauthorized" } }, { status: 401 });
      }
      return "actor" in answer
        ? Response.json({ actor: answer.actor, principal: PRINCIPAL })
        : Response.json(
            { error: { code: "refused", message: answer.reason } },
            { status: answer.status },
          );
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  return { doFetch, requests, registry };
}

/** Scripted operator answers, in order; any question beyond the script fails the test. */
function operator(answers: (string | boolean)[] = []) {
  const queue = [...answers];
  const asked: string[] = [];
  const next = (question: string) => {
    asked.push(question);
    if (queue.length === 0) throw new Error(`Unexpected question: ${question}`);
    return queue.shift() as string | boolean;
  };
  return {
    asked,
    prompt: {
      ask: async (question: string, options: { fallback?: string } = {}) => {
        const answer = next(question);
        return answer === "" ? (options.fallback ?? "") : String(answer);
      },
      confirm: async (question: string) => next(question) === true,
    },
  };
}

function run(
  answers: SetupAnswers,
  options: {
    endpoints?: Endpoints;
    script?: (string | boolean)[];
    node?: string;
    docker?: string;
    linkedProjectId?: string;
    verify?: boolean;
    /** The usual admin secret file setup looks at; none by default. */
    adminSecretFile?: string;
    /** A machine the fake registry paired before this run. */
    paired?: { name: string; publicKey: string };
  } = {},
) {
  const { doFetch, requests, registry } = network(options.endpoints ?? {});
  if (options.paired) registry.paired.set(options.paired.name, options.paired.publicKey);
  const { prompt, asked } = operator(options.script);
  const lines: string[] = [];
  const calls: string[] = [];
  const deps: SetupDeps = {
    envFile,
    stateDir,
    host: mac,
    nodeVersion: options.node ?? "24.23.0",
    dockerProblem: () => options.docker,
    linkedProjectId: () => options.linkedProjectId,
    fetch: doFetch,
    hostname: () => "Reviewer-Box.local",
    ...(options.adminSecretFile ? { adminSecretFile: options.adminSecretFile } : {}),
    checkHost: () => calls.push("checkHost"),
    start: async () => {
      calls.push("start");
    },
    verify: async () => {
      calls.push("verify");
      return options.verify ?? true;
    },
    prompt,
    say: (line) => lines.push(line),
  };
  return setup(answers, deps).then((passed) => ({
    passed,
    output: lines.join("\n"),
    asked,
    calls,
    requests,
    registry,
  }));
}

/** Every answer as flags, so no question is asked. */
const flags = (extra: Partial<SetupAnswers> = {}): SetupAnswers => ({
  endpointUrl: ENDPOINT,
  keyFile,
  bridgeUrl: BRIDGE,
  projectId: PROJECT,
  name: "reviewer-box",
  pairingCode: PAIRING_CODE,
  verify: false,
  ...extra,
});

/** The machine an earlier run paired, for a later run's fresh fake registry. */
function pairedAs(registry: Registry): { name: string; publicKey: string } {
  const [name, publicKey] = [...registry.paired][0] ?? ["", ""];
  return { name, publicKey };
}

describe("pnpm factory setup: prerequisites", () => {
  it.each([
    ["22.22.0", /Node 24/],
    ["24.5.0", /Node 24\.5.*later Node 24/s],
  ])("refuses Node %s before it writes anything", async (node, message) => {
    const { passed, output } = await run(flags(), { node });

    expect(passed).toBe(false);
    expect(output).toMatch(message);
    expect(existsSync(envFile)).toBe(false);
  });

  it("refuses to go on without a running Docker, naming the problem", async () => {
    const { passed, output } = await run(flags(), { docker: "Docker is not running" });

    expect(passed).toBe(false);
    expect(output).toContain("Docker is not running");
    expect(existsSync(envFile)).toBe(false);
  });
});

describe("pnpm factory setup: first run", () => {
  it("sets up the reviewer from flags alone, checks every link and starts it", async () => {
    const { passed, output, asked, calls } = await run(flags({ verify: true }));

    expect(passed).toBe(true);
    expect(asked).toEqual([]);
    const env = readComposeSettings(envFile);
    expect(env.MODEL_ENDPOINT_URL).toBe(ENDPOINT);
    expect(env.BOARD_REVIEW_CHANNEL).toBe("review");
    expect(env.BOARD_TRUSTED_PRODUCER).toBe(`${PRINCIPAL}+github-bridge`);
    expect(env.GITHUB_BRIDGE_URL).toBe(`${BRIDGE}/api/github/repository-access`);
    expect(calls).toEqual(["checkHost", "start", "verify"]);
    expect(output).toContain(`${PRINCIPAL}+reviewer`);
    // No secret ever reaches the output.
    expect(output).not.toContain(MODEL_KEY);
    expect(output).not.toContain(PAIRING_CODE);
    expect(output).not.toContain(SESSION);
    expect(output).not.toContain(agentKey().split("\n")[1]);
  });

  it("asks for what it cannot find, suggesting the local endpoint and reading the linked project", async () => {
    const { passed, asked } = await run(
      {},
      {
        // Endpoint URL (empty takes the suggestion), key file, bridge URL, machine name (empty
        // takes the one made from the host name), pairing code, run verify?
        script: ["", keyFile, BRIDGE, "", PAIRING_CODE, false],
        linkedProjectId: PROJECT,
      },
    );

    expect(passed).toBe(true);
    expect(asked).toHaveLength(6);
    expect(asked[0]).toContain(ENDPOINT);
    expect(asked[3]).toContain("[reviewer-box]");
    expect(asked[4]).toContain("pnpm factory pair create --name reviewer-box --agents reviewer");
    expect(readComposeSettings(envFile).BOARD_TRUSTED_PRODUCER).toBe(`${PRINCIPAL}+github-bridge`);
  });

  it("asks for the project id when apps/github is not linked, and refuses one that is not a project id", async () => {
    const { projectId: _, ...withoutProject } = flags();
    const { passed, output } = await run(withoutProject, {
      script: ["access-guild-github"],
    });

    expect(passed).toBe(false);
    expect(output).toMatch(/prj_/);
  });
});

describe("pnpm factory setup: the model endpoint check", () => {
  it("names the host-side URL when the endpoint does not answer", async () => {
    const { passed, output } = await run(flags(), { endpoints: { models: "down" } });

    expect(passed).toBe(false);
    expect(output).toContain("http://127.0.0.1:8317/v1/models");
    expect(readComposeSettings(envFile).MODEL_ENDPOINT_URL).toBeUndefined();
  });

  it("refuses an endpoint that answers without a key", async () => {
    const { passed, output } = await run(flags(), {
      endpoints: { models: { anonymous: 200, withKey: 200 } },
    });

    expect(passed).toBe(false);
    expect(output).toMatch(/without a key/);
  });

  it("refuses a key the endpoint rejects", async () => {
    const { passed, output } = await run(flags(), {
      endpoints: { models: { anonymous: 401, withKey: 401 } },
    });

    expect(passed).toBe(false);
    expect(output).toMatch(/refuses the client key/);
    expect(output).not.toContain(MODEL_KEY);
  });
});

describe("pnpm factory setup: pairing this machine", () => {
  it("pairs a new agent key with the code, stores it 0400 and sends the bridge only its public half", async () => {
    const { passed, output, requests, registry } = await run(flags());

    expect(passed).toBe(true);
    const keyPath = join(stateDir, AGENT_KEY_FILE);
    expect(statSync(keyPath).mode & 0o777).toBe(0o400);
    const publicKey = registry.paired.get("reviewer-box") ?? "";
    expect(output).toContain(
      `✓ Paired reviewer-box as reviewer (key ${agentKeyFingerprint(publicKey)})`,
    );
    const body = requests.find((request) => request.url.endsWith("/api/agents/pair"))?.body ?? "";
    expect(body).not.toContain("PRIVATE");
    expect(body).not.toContain(agentKey().split("\n")[1]);
    // The gateway saw the session token, never a legacy key.
    expect(bridgeKey()).toBe("");
    expect(
      requests.find((request) => request.url.endsWith("/api/board-gateway/me"))?.authorization,
    ).toBe(`Bearer ${SESSION}`);
  });

  it("makes the pairing code itself with the operator's admin secret file, printing neither", async () => {
    const { pairingCode: _, ...withoutCode } = flags();
    const { passed, output, asked, requests } = await run(withoutCode, { adminSecretFile });

    expect(passed).toBe(true);
    expect(asked).toEqual([]);
    expect(output).toContain(
      `Made a pairing code for reviewer-box with the admin secret in ${adminSecretFile}`,
    );
    expect(output).not.toContain(MADE_CODE);
    expect(output).not.toContain(ADMIN_SECRET);
    expect(
      requests.find((request) => request.url.endsWith("/api/agents/pairing-codes"))?.authorization,
    ).toBe(`Bearer ${ADMIN_SECRET}`);
  });

  it("refuses an admin secret file other users can read", async () => {
    const { pairingCode: _, ...withoutCode } = flags();
    writeFileSync(join(root, "open-secret"), ADMIN_SECRET, { mode: 0o644 });
    const { passed, output } = await run({
      ...withoutCode,
      adminSecretFile: join(root, "open-secret"),
    });

    expect(passed).toBe(false);
    expect(output).toContain("chmod 600");
    expect(output).not.toContain(ADMIN_SECRET);
  });

  it("refuses a wrong or expired code, says how to make a new one and keeps no key", async () => {
    const { passed, output, calls } = await run(flags({ pairingCode: "WRNG-CODE-0000" }));

    expect(passed).toBe(false);
    expect(output).toContain("pnpm factory pair create --name reviewer-box --agents reviewer");
    expect(existsSync(join(stateDir, AGENT_KEY_FILE)) && agentKey().trim()).toBeFalsy();
    expect(calls).not.toContain("start");
  });

  it("refuses a name the registry cannot hold", async () => {
    const { passed, output } = await run(flags({ name: "Reviewer Box" }));

    expect(passed).toBe(false);
    expect(output).toMatch(/lowercase letters, digits and inner hyphens/);
  });

  it("pairs again when the bridge no longer knows this machine's key", async () => {
    await run(flags());
    const before = agentKey();

    // A fresh registry: the stored key is unknown there, as after a revocation.
    const { passed, output, asked } = await run({ verify: false }, { script: ["", PAIRING_CODE] });

    expect(passed).toBe(true);
    expect(output).toContain("Pair this machine again");
    expect(asked).toHaveLength(2);
    expect(agentKey()).not.toBe(before);
  });
});

describe("pnpm factory setup: the legacy reviewer access key", () => {
  it("shows the one Vercel command when the bridge rejects the key, then checks again", async () => {
    const { passed, output, asked, calls } = await run(flags({ legacyKey: true }), {
      endpoints: {
        gateway: [
          { status: 500, reason: "bridge misconfigured: REVIEWER_ACCESS_KEY is unset" },
          { status: 200, actor: `${PRINCIPAL}+reviewer` },
        ],
      },
      script: [true],
    });

    expect(passed).toBe(true);
    expect(output).toContain("REVIEWER_ACCESS_KEY is unset");
    expect(output).toContain(
      `tr -d '\\n' < ${join(stateDir, BRIDGE_KEY_FILE)} | vercel env add REVIEWER_ACCESS_KEY production --sensitive`,
    );
    expect(output).toMatch(/[Rr]edeploy/);
    expect(asked).toHaveLength(1);
    expect(calls).toContain("start");
  });

  it("stops without starting the reviewer when the operator does not check again", async () => {
    const { passed, calls } = await run(flags({ legacyKey: true }), {
      endpoints: { gateway: [{ status: 401, reason: "missing or wrong reviewer access key" }] },
      script: [false],
    });

    expect(passed).toBe(false);
    expect(calls).not.toContain("start");
  });

  it("keeps using the legacy key on a machine that has only it, asking nothing", async () => {
    await run(flags({ legacyKey: true }));
    const key = bridgeKey();

    const { passed, asked, output } = await run({ verify: false });

    expect(passed).toBe(true);
    expect(asked).toEqual([]);
    expect(bridgeKey()).toBe(key);
    expect(output).toContain("accepts the legacy reviewer access key");
    expect(existsSync(join(stateDir, AGENT_KEY_FILE)) && agentKey().trim()).toBeFalsy();
  });
});

describe("pnpm factory setup: the Board gateway check", () => {
  it("refuses a bridge that is another Vercel project than the one named", async () => {
    const { passed, output, calls } = await run(flags(), {
      endpoints: {
        gateway: [{ status: 200, actor: "vercel:project:prj_other:production+reviewer" }],
      },
    });

    expect(passed).toBe(false);
    expect(output).toContain("prj_other");
    expect(output).toContain(PROJECT);
    expect(calls).not.toContain("start");
  });

  it("says when nothing answers at the bridge URL", async () => {
    const { passed, output } = await run(flags(), { endpoints: { gateway: ["down"] } });

    expect(passed).toBe(false);
    expect(output).toContain(`${BRIDGE}/api/board-gateway/me`);
  });
});

describe("pnpm factory setup: running it again", () => {
  it("skips the steps that are done, asks nothing, keeps the key and still checks the bridge", async () => {
    const first = await run(flags());
    const key = agentKey();

    const { passed, output, asked, calls, requests } = await run(
      { verify: false },
      { paired: pairedAs(first.registry) },
    );

    expect(passed).toBe(true);
    expect(asked).toEqual([]);
    expect(agentKey()).toBe(key);
    expect(output).toMatch(/✓ This machine is paired as reviewer-box/);
    expect(output).toMatch(/✓ Model endpoint/);
    expect(output).toMatch(/✓ Bridge/);
    expect(requests.some((request) => request.url.endsWith("/api/board-gateway/me"))).toBe(true);
    expect(calls).toContain("start");
  });

  it("changes a step when a flag names a different value", async () => {
    const first = await run(flags());

    const { passed } = await run(
      { bridgeUrl: BRIDGE, projectId: "prj_moved", verify: false },
      {
        paired: pairedAs(first.registry),
        endpoints: {
          gateway: [{ status: 200, actor: "vercel:project:prj_moved:production+reviewer" }],
        },
      },
    );

    expect(passed).toBe(true);
    expect(readComposeSettings(envFile).BOARD_TRUSTED_PRODUCER).toBe(
      "vercel:project:prj_moved:production+github-bridge",
    );
  });

  it("reports a failed acceptance run", async () => {
    const { passed } = await run(flags({ verify: true }), { verify: false });

    expect(passed).toBe(false);
  });
});
