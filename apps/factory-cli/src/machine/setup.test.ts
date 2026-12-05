import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentKeyFingerprint } from "@access-guild/contracts/agent-pairing";
import { beforeEach, describe, expect, it } from "vitest";
import {
  dockerProblem,
  linkedProjectId,
  type SetupAnswers,
  type SetupDeps,
  setup,
} from "./setup.ts";
import { AGENT_KEY_FILE, type HostUser, readComposeSettings } from "./state.ts";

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

const agentKey = () => readFileSync(join(stateDir, AGENT_KEY_FILE), "utf8");

interface Endpoints {
  models?: { anonymous: number; withKey: number } | "down";
  gateway?: ({ status: 200; actor: string } | { status: number; reason: string } | "down")[];
}

interface Registry {
  publicKeyByName: Map<string, string>;
  nameByCode: Map<string, string>;
}

function network(endpoints: Endpoints) {
  const requests: { url: string; authorization: string | null; body?: string }[] = [];
  const registry: Registry = {
    publicKeyByName: new Map(),
    nameByCode: new Map([[PAIRING_CODE, "reviewer-box"]]),
  };
  const gateway = [...(endpoints.gateway ?? [])];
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
      registry.nameByCode.set(MADE_CODE, input_.name ?? "");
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
      if (registry.nameByCode.get(input_.code ?? "") !== name) {
        return Response.json(
          {
            error: { code: "invalid_code", message: "the pairing code is not valid for this name" },
          },
          { status: 401 },
        );
      }
      registry.nameByCode.delete(input_.code ?? "");
      registry.publicKeyByName.set(name, input_.publicKey ?? "");
      return Response.json(
        {
          name,
          roles: ["reviewer", "explainer"],
          fingerprint: agentKeyFingerprint(input_.publicKey ?? ""),
          pairedAt: "2026-12-03T10:00:00.000Z",
          status: "active",
        },
        { status: 201 },
      );
    }
    if (url === `${BRIDGE}/api/agents/session`) {
      const name = [...registry.publicKeyByName].find(
        ([, key]) => agentKeyFingerprint(key) === input_.fingerprint,
      )?.[0];
      if (!name) {
        return Response.json(
          { error: { code: "key_revoked", message: "this key was revoked" } },
          { status: 401 },
        );
      }
      return Response.json({
        token: `${SESSION}-${input_.role}`,
        expiresAt: "2026-12-03T10:15:00.000Z",
        name,
        role: input_.role,
        fingerprint: input_.fingerprint,
      });
    }
    if (url === `${BRIDGE}/api/board-gateway/me`) {
      const role = authorization?.slice(`Bearer ${SESSION}-`.length);
      const answer =
        (gateway.length > 1 ? gateway.shift() : gateway[0]) ??
        ({ status: 200, actor: `${PRINCIPAL}+${role}` } as const);
      if (answer === "down") throw new TypeError("fetch failed");
      if (!authorization?.startsWith(`Bearer ${SESSION}-`)) {
        return Response.json({ error: { code: "unauthorized" } }, { status: 401 });
      }
      return "actor" in answer
        ? Response.json({
            actor: answer.actor.replace(/\+reviewer$/, `+${role}`),
            principal: PRINCIPAL,
          })
        : Response.json(
            { error: { code: "refused", message: answer.reason } },
            { status: answer.status },
          );
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  return { doFetch, requests, registry };
}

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
    started?: boolean;
    adminSecretFile?: string;
    paired?: { name: string; publicKey: string };
  } = {},
) {
  const { doFetch, requests, registry } = network(options.endpoints ?? {});
  if (options.paired) registry.publicKeyByName.set(options.paired.name, options.paired.publicKey);
  const { prompt, asked } = operator(options.script);
  const lines: string[] = [];
  const calls: string[] = [];
  const starts: { recreate: boolean }[] = [];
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
    start: async (start) => {
      calls.push("start");
      starts.push(start);
      return options.started ?? true;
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
    starts,
    requests,
    registry,
  }));
}

const flags = (extra: Partial<SetupAnswers> = {}): SetupAnswers => ({
  modelApiUrl: ENDPOINT,
  keyFile,
  bridgeUrl: BRIDGE,
  projectId: PROJECT,
  name: "reviewer-box",
  pairingCode: PAIRING_CODE,
  verify: false,
  ...extra,
});

function pairedAs(registry: Registry): { name: string; publicKey: string } {
  const [name, publicKey] = [...registry.publicKeyByName][0] ?? ["", ""];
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
    expect(env.MODEL_API_URL).toBe(ENDPOINT);
    expect(env.BOARD_CHANNEL).toBe("review");
    expect(env.BOARD_TRUSTED_PRODUCER).toBe(`${PRINCIPAL}+bridge`);
    expect(env.BRIDGE_URL).toBe(`${BRIDGE}/api/github/repository-access`);
    expect(calls).toEqual(["checkHost", "start", "verify"]);
    expect(output).toContain(`${PRINCIPAL}+reviewer`);
    expect(output).not.toContain(MODEL_KEY);
    expect(output).not.toContain(PAIRING_CODE);
    expect(output).not.toContain(SESSION);
    expect(output).not.toContain(agentKey().split("\n")[1]);
  });

  it("asks for what it cannot find, reading the linked project", async () => {
    const machineNameFromHost = "";
    const runVerify = false;
    const { passed, asked } = await run(
      {},
      {
        script: [ENDPOINT, keyFile, BRIDGE, machineNameFromHost, PAIRING_CODE, runVerify],
        linkedProjectId: PROJECT,
      },
    );

    expect(passed).toBe(true);
    expect(asked).toHaveLength(6);
    expect(asked[0]).not.toContain("[");
    expect(asked[3]).toContain("[reviewer-box]");
    expect(asked[4]).toContain(
      "pnpm factory pair create --name reviewer-box --agents reviewer,explainer",
    );
    expect(readComposeSettings(envFile).BOARD_TRUSTED_PRODUCER).toBe(`${PRINCIPAL}+bridge`);
  });

  it("suggests no model API, and stops when none is given", async () => {
    const { modelApiUrl: _, ...withoutModelApi } = flags();
    const { passed, asked, output } = await run(withoutModelApi, { script: [""] });

    expect(passed).toBe(false);
    expect(asked[0]).toMatch(/OpenAI-compatible model API:$/);
    expect(output).toContain("--model-api-url");
    expect(readComposeSettings(envFile).MODEL_API_URL).toBeUndefined();
  });

  it("asks for the project id when apps/bridge is not linked, and refuses one that is not a project id", async () => {
    const { projectId: _, ...withoutProject } = flags();
    const { passed, output } = await run(withoutProject, {
      script: ["access-guild-github"],
    });

    expect(passed).toBe(false);
    expect(output).toMatch(/prj_/);
  });
});

describe("pnpm factory setup: the model API check", () => {
  it("refuses a remote plain http:// model API before it sends the key there", async () => {
    const { passed, output, requests } = await run(
      flags({ modelApiUrl: "http://models.example.com/v1" }),
    );

    expect(passed).toBe(false);
    expect(output).toContain("use https://");
    expect(requests.filter((request) => request.url.includes("models.example.com"))).toEqual([]);
  });

  it("names the host-side URL when the model API does not answer", async () => {
    const { passed, output } = await run(flags(), { endpoints: { models: "down" } });

    expect(passed).toBe(false);
    expect(output).toContain("http://127.0.0.1:8317/v1/models");
    expect(readComposeSettings(envFile).MODEL_API_URL).toBeUndefined();
  });

  it("refuses a model API that answers without a key", async () => {
    const { passed, output } = await run(flags(), {
      endpoints: { models: { anonymous: 200, withKey: 200 } },
    });

    expect(passed).toBe(false);
    expect(output).toMatch(/without a key/);
  });

  it("refuses a key the model API rejects", async () => {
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
    const publicKey = registry.publicKeyByName.get("reviewer-box") ?? "";
    expect(output).toContain(
      `✓ Paired reviewer-box as reviewer, explainer (key ${agentKeyFingerprint(publicKey)})`,
    );
    const body = requests.find((request) => request.url.endsWith("/api/agents/pair"))?.body ?? "";
    expect(body).not.toContain("PRIVATE");
    expect(body).not.toContain(agentKey().split("\n")[1]);
    expect(
      requests
        .filter((request) => request.url.endsWith("/api/board-gateway/me"))
        .map((request) => request.authorization),
    ).toEqual([`Bearer ${SESSION}-reviewer`, `Bearer ${SESSION}-explainer`]);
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
    expect(output).toContain(
      "pnpm factory pair create --name reviewer-box --agents reviewer,explainer",
    );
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

    const { passed, output, asked, starts } = await run(
      { verify: false },
      { script: ["", PAIRING_CODE] },
    );

    expect(passed).toBe(true);
    expect(output).toContain("Pair this machine again");
    expect(asked).toHaveLength(2);
    expect(starts).toEqual([{ recreate: true }]);
    expect(agentKey()).not.toBe(before);
  });

  it("recreates the agents after it stores a new agent key, so they read it", async () => {
    const { passed, starts } = await run(flags());

    expect(passed).toBe(true);
    expect(starts).toEqual([{ recreate: true }]);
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

    const { passed, output, asked, starts, requests } = await run(
      { verify: false },
      { paired: pairedAs(first.registry) },
    );

    expect(passed).toBe(true);
    expect(asked).toEqual([]);
    expect(agentKey()).toBe(key);
    expect(output).toMatch(/✓ This machine is paired as reviewer-box/);
    expect(output).toMatch(/✓ Model API/);
    expect(output).toMatch(/✓ Bridge/);
    expect(requests.some((request) => request.url.endsWith("/api/board-gateway/me"))).toBe(true);
    expect(starts).toEqual([{ recreate: false }]);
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
      "vercel:project:prj_moved:production+bridge",
    );
  });

  it("reports a failed verify", async () => {
    const { passed } = await run(flags({ verify: true }), { verify: false });

    expect(passed).toBe(false);
  });

  it("stops before verify when an agent is not ready", async () => {
    const { passed, output, calls } = await run(flags({ verify: true }), { started: false });

    expect(passed).toBe(false);
    expect(output).toMatch(/Not every agent is ready/);
    expect(calls).not.toContain("verify");
  });
});

describe("Docker prerequisite", () => {
  it.each([
    [{ installed: false }, /not installed/],
    [{ installed: true, compose: "1.29.2", server: "27.0.1" }, /Compose v2 is not available/],
    [{ installed: true, compose: "v2.39.1" }, /not running/],
  ])("names the problem for %j", (versions, problem) => {
    expect(dockerProblem(versions)).toMatch(problem);
  });

  it("accepts Docker with Compose v2 and a running server", () => {
    expect(dockerProblem({ installed: true, compose: "2.39.1", server: "27.0.1" })).toBe(undefined);
  });
});

describe("linked bridge project", () => {
  const linkedFile = () => join(root, "apps/bridge/.vercel/project.json");
  const link = (contents: string) => {
    mkdirSync(join(root, "apps/bridge/.vercel"), { recursive: true });
    writeFileSync(linkedFile(), contents);
  };

  it("reads the project id Vercel linked", () => {
    link(JSON.stringify({ projectId: PROJECT, orgId: "team_x" }));

    expect(linkedProjectId(root)).toBe(PROJECT);
  });

  it.each([["not json"], [JSON.stringify({ projectId: 7 })]])(
    "ignores a link file it cannot read: %s",
    (contents) => {
      link(contents);

      expect(linkedProjectId(root)).toBe(undefined);
    },
  );

  it("finds no project when the bridge is not linked", () => {
    expect(linkedProjectId(root)).toBe(undefined);
  });
});
