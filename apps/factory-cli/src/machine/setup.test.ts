import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentRole } from "@access-guild/contracts/agent-roles";
import { beforeEach, describe, expect, it } from "vitest";
import { HubRefusal } from "../hub/hub-client.ts";
import { dockerProblem, type SetupAnswers, type SetupDeps, setup } from "./setup.ts";
import { type HostUser, readComposeSettings } from "./state.ts";

const mac: HostUser = { platform: "darwin", uid: 501, gid: 20 };
const ENDPOINT = "http://host.docker.internal:8317/v1";
const HUB_URL = "https://happy-otter-123.convex.cloud";
const MODEL_KEY = "issued-model-key-0123456789";
const REVIEWER_KEY = `agm_${"R".repeat(43)}`;
const EXPLAINER_KEY = `agm_${"E".repeat(43)}`;
const NEW_REVIEWER_KEY = `agm_${"N".repeat(43)}`;

let root: string;
let envFile: string;
let stateDir: string;
let keyFile: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "factory-setup-"));
  envFile = join(root, ".env");
  stateDir = join(root, ".state");
  keyFile = join(root, "issued-key");
  writeFileSync(keyFile, `${MODEL_KEY}\n`, { mode: 0o400 });
});

const machineKeyFile = (role: AgentRole) => join(stateDir, role, "machine-key");
const storedKey = (role: AgentRole) =>
  existsSync(machineKeyFile(role)) ? readFileSync(machineKeyFile(role), "utf8").trim() : "";

type Models = { anonymous: number; withKey: number } | "down";

function modelApi(models: Models = { anonymous: 401, withKey: 200 }) {
  const requests: string[] = [];
  const doFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    requests.push(url);
    if (url !== "http://127.0.0.1:8317/v1/models") return new Response("", { status: 404 });
    if (models === "down") throw new TypeError("fetch failed");
    const authorization = new Headers(init?.headers).get("authorization");
    return new Response("{}", {
      status: authorization === `Bearer ${MODEL_KEY}` ? models.withKey : models.anonymous,
    });
  }) as typeof fetch;
  return { doFetch, requests };
}

const KNOWN_KEYS: Record<string, { machine: string; role: AgentRole }> = {
  [REVIEWER_KEY]: { machine: "laptop", role: "reviewer" },
  [EXPLAINER_KEY]: { machine: "laptop", role: "explainer" },
  [NEW_REVIEWER_KEY]: { machine: "laptop", role: "reviewer" },
};

function hub(options: { revoked?: string[]; down?: boolean } = {}) {
  const asked: { hubUrl: string; machineKey: string }[] = [];
  const whoami = async (hubUrl: string, machineKey: string) => {
    asked.push({ hubUrl, machineKey });
    if (options.down) throw new Error(`no answer from the hub at ${hubUrl} (TypeError)`);
    const identity = KNOWN_KEYS[machineKey];
    if (!identity || options.revoked?.includes(machineKey)) {
      throw new HubRefusal("key-refused", "unknown or revoked machine key");
    }
    return identity;
  };
  return { whoami, asked };
}

type Answer = string | boolean;

function operator(answers: Answer[]) {
  const queue = [...answers];
  const asked: string[] = [];
  const next = (question: string) => {
    asked.push(question);
    if (queue.length === 0) throw new Error(`Unexpected question: ${question}`);
    return queue.shift() as Answer;
  };
  return {
    asked,
    prompt: {
      ask: async (question: string, options: { fallback?: string } = {}) => {
        const answer = next(question);
        return answer === "" ? (options.fallback ?? "") : String(answer);
      },
      confirm: async (question: string) => next(question) === true,
      secret: async (question: string) => String(next(question)),
    },
  };
}

interface RunOptions {
  script?: Answer[];
  models?: Models;
  hub?: ReturnType<typeof hub>;
  node?: string;
  docker?: string;
  verify?: boolean;
  started?: boolean;
}

async function run(answers: SetupAnswers, options: RunOptions = {}) {
  const { doFetch, requests } = modelApi(options.models);
  const { prompt, asked } = operator(options.script ?? []);
  const theHub = options.hub ?? hub();
  const lines: string[] = [];
  const calls: string[] = [];
  const starts: { recreate: boolean }[] = [];
  const deps: SetupDeps = {
    envFile,
    stateDir,
    host: mac,
    nodeVersion: options.node ?? "24.23.0",
    dockerProblem: () => options.docker,
    fetch: doFetch,
    whoami: theHub.whoami,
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
  const passed = await setup(answers, deps);
  return { passed, output: lines.join("\n"), asked, calls, starts, requests, hub: theHub };
}

const flags = (extra: Partial<SetupAnswers> = {}): SetupAnswers => ({
  modelApiUrl: ENDPOINT,
  keyFile,
  hubUrl: HUB_URL,
  verify: false,
  ...extra,
});

const BOTH_ROLES: Answer[] = [true, REVIEWER_KEY, true, EXPLAINER_KEY];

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
  it("sets up both agents with the hub URL and their machine keys, and starts them", async () => {
    const { passed, output, asked, calls, starts } = await run(flags({ verify: true }), {
      script: BOTH_ROLES,
    });

    expect(passed).toBe(true);
    expect(asked).toEqual([
      "Does this machine run the reviewer?",
      expect.stringContaining("reviewer machine key"),
      "Does this machine run the explainer?",
      expect.stringContaining("explainer machine key"),
    ]);
    const env = readComposeSettings(envFile);
    expect(env.MODEL_API_URL).toBe(ENDPOINT);
    expect(env.HUB_URL).toBe(HUB_URL);
    expect(env).not.toHaveProperty("BRIDGE_URL");
    expect(storedKey("reviewer")).toBe(REVIEWER_KEY);
    expect(storedKey("explainer")).toBe(EXPLAINER_KEY);
    expect(statSync(machineKeyFile("reviewer")).mode & 0o777).toBe(0o400);
    expect(calls).toEqual(["checkHost", "start", "verify"]);
    expect(starts).toEqual([{ recreate: true }]);
    expect(output).toContain("✓ reviewer machine key of laptop");
    for (const secret of [MODEL_KEY, REVIEWER_KEY, EXPLAINER_KEY]) {
      expect(output).not.toContain(secret);
    }
  });

  it("asks for the hub URL when it has none", async () => {
    const { hubUrl: _, ...withoutHub } = flags();

    const { passed, asked } = await run(withoutHub, { script: [HUB_URL, ...BOTH_ROLES] });

    expect(passed).toBe(true);
    expect(asked[0]).toMatch(/Hub URL/);
    expect(readComposeSettings(envFile).HUB_URL).toBe(HUB_URL);
  });

  it("refuses a hub URL that is not https", async () => {
    const { passed, output } = await run(flags({ hubUrl: "http://hub.example.test" }));

    expect(passed).toBe(false);
    expect(output).toContain("https://");
    expect(readComposeSettings(envFile).HUB_URL).toBeUndefined();
  });

  it("runs only the roles the operator chooses, leaving the others off", async () => {
    const {
      passed,
      output,
      hub: theHub,
    } = await run(flags(), {
      script: [false, true, EXPLAINER_KEY],
    });

    expect(passed).toBe(true);
    expect(storedKey("reviewer")).toBe("");
    expect(storedKey("explainer")).toBe(EXPLAINER_KEY);
    expect(output).toMatch(/reviewer: off/);
    expect(theHub.asked).toEqual([{ hubUrl: HUB_URL, machineKey: EXPLAINER_KEY }]);
  });

  it("checks each key with whoami before it stores it, refusing another role's key", async () => {
    const { passed, output, calls } = await run(flags(), {
      script: [true, EXPLAINER_KEY],
    });

    expect(passed).toBe(false);
    expect(output).toMatch(/machine key of the explainer on laptop, not the reviewer/);
    expect(storedKey("reviewer")).toBe("");
    expect(calls).not.toContain("start");
  });

  it("refuses a key without the agm_ form, never showing it", async () => {
    const { passed, output } = await run(flags(), { script: [true, "sk-not-a-machine-key"] });

    expect(passed).toBe(false);
    expect(output).toMatch(/agm_/);
    expect(output).not.toContain("sk-not-a-machine-key");
  });

  it("stops when this machine runs no agent", async () => {
    const { passed, output, calls } = await run(flags(), { script: [false, false] });

    expect(passed).toBe(false);
    expect(output).toMatch(/runs no agent.*pnpm factory machine-key <role>/s);
    expect(calls).not.toContain("start");
  });

  it("says when the hub does not answer", async () => {
    const { passed, output } = await run(flags(), {
      script: [true, REVIEWER_KEY],
      hub: hub({ down: true }),
    });

    expect(passed).toBe(false);
    expect(output).toContain(`no answer from the hub at ${HUB_URL}`);
  });

  it("asks whoami on this machine's loopback for a hub at host.docker.internal", async () => {
    const { passed, hub: theHub } = await run(
      flags({ hubUrl: "http://host.docker.internal:3210" }),
      { script: [true, REVIEWER_KEY, false] },
    );

    expect(passed).toBe(true);
    expect(readComposeSettings(envFile).HUB_URL).toBe("http://host.docker.internal:3210");
    expect(theHub.asked[0]?.hubUrl).toBe("http://127.0.0.1:3210");
  });
});

describe("pnpm factory setup: the model API check", () => {
  it("refuses a remote plain http:// model API before it sends the key there", async () => {
    const { passed, output, requests } = await run(
      flags({ modelApiUrl: "http://models.example.com/v1" }),
    );

    expect(passed).toBe(false);
    expect(output).toContain("use https://");
    expect(requests.filter((url) => url.includes("models.example.com"))).toEqual([]);
  });

  it("names the host-side URL when the model API does not answer", async () => {
    const { passed, output } = await run(flags(), { models: "down" });

    expect(passed).toBe(false);
    expect(output).toContain("http://127.0.0.1:8317/v1/models");
    expect(readComposeSettings(envFile).MODEL_API_URL).toBeUndefined();
  });

  it("refuses a model API that answers without a key", async () => {
    const { passed, output } = await run(flags(), { models: { anonymous: 200, withKey: 200 } });

    expect(passed).toBe(false);
    expect(output).toMatch(/without a key/);
  });

  it("refuses a key the model API rejects", async () => {
    const { passed, output } = await run(flags(), { models: { anonymous: 401, withKey: 401 } });

    expect(passed).toBe(false);
    expect(output).toMatch(/refuses the client key/);
    expect(output).not.toContain(MODEL_KEY);
  });

  it("suggests no model API, and stops when none is given", async () => {
    const { modelApiUrl: _, ...withoutModelApi } = flags();
    const { passed, asked, output } = await run(withoutModelApi, { script: [""] });

    expect(passed).toBe(false);
    expect(asked[0]).toMatch(/OpenAI-compatible model API:$/);
    expect(output).toContain("--model-api-url");
  });
});

describe("pnpm factory setup: running it again", () => {
  it("skips the steps that are done, asks nothing, and still checks the stored keys", async () => {
    await run(flags(), { script: BOTH_ROLES });

    const { passed, output, asked, starts, hub: theHub } = await run({ verify: false });

    expect(passed).toBe(true);
    expect(asked).toEqual([]);
    expect(output).toMatch(/✓ Model API/);
    expect(output).toMatch(/✓ Hub https:\/\/happy-otter-123\.convex\.cloud/);
    expect(theHub.asked.map((call) => call.machineKey)).toEqual([REVIEWER_KEY, EXPLAINER_KEY]);
    expect(starts).toEqual([{ recreate: false }]);
  });

  it("asks for a new key when the hub refuses a stored one, and recreates the agents", async () => {
    await run(flags(), { script: BOTH_ROLES });

    const { passed, output, asked, starts } = await run(
      { verify: false },
      { script: [NEW_REVIEWER_KEY], hub: hub({ revoked: [REVIEWER_KEY] }) },
    );

    expect(passed).toBe(true);
    expect(output).toMatch(/hub refuses the reviewer machine key.*revoked/);
    expect(asked).toEqual([expect.stringContaining("reviewer machine key")]);
    expect(storedKey("reviewer")).toBe(NEW_REVIEWER_KEY);
    expect(starts).toEqual([{ recreate: true }]);
  });

  it("asks again about a role it left off", async () => {
    await run(flags(), { script: [false, true, EXPLAINER_KEY] });

    const { passed, asked } = await run({ verify: false }, { script: [false] });

    expect(passed).toBe(true);
    expect(asked).toEqual(["Does this machine run the reviewer?"]);
  });

  it("moves the agents to another hub when --hub-url names one", async () => {
    await run(flags(), { script: BOTH_ROLES });

    const { passed } = await run({ hubUrl: "https://brave-fox-456.convex.cloud", verify: false });

    expect(passed).toBe(true);
    expect(readComposeSettings(envFile).HUB_URL).toBe("https://brave-fox-456.convex.cloud");
  });

  it("reports a failed verify", async () => {
    const { passed } = await run(flags({ verify: true }), { script: BOTH_ROLES, verify: false });

    expect(passed).toBe(false);
  });

  it("stops before verify when an agent is not ready", async () => {
    const { passed, output, calls } = await run(flags({ verify: true }), {
      script: BOTH_ROLES,
      started: false,
    });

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
