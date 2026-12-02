import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { type SetupAnswers, type SetupDeps, setup } from "./setup.ts";
import { BRIDGE_KEY_FILE, type HostUser, readComposeSettings } from "./state.ts";

const mac: HostUser = { platform: "darwin", uid: 501, gid: 20 };
const ENDPOINT = "http://host.docker.internal:8317/v1";
const BRIDGE = "https://bridge.example.test";
const PROJECT = "prj_bridge123";
const PRINCIPAL = `vercel:project:${PROJECT}:production`;
const MODEL_KEY = "issued-model-key-0123456789";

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

/** The bridge's reviewer access key as `bridge-access` generated it. */
const bridgeKey = () => readFileSync(join(stateDir, BRIDGE_KEY_FILE), "utf8").trim();

interface Endpoints {
  /** The model endpoint's `/models` answer without a key, and with the right key. */
  models?: { anonymous: number; withKey: number } | "down";
  /** The bridge gateway's `/me` answers, one per check, as status and actor or error reason. */
  gateway?: ({ status: 200; actor: string } | { status: number; reason: string } | "down")[];
}

/** A fake network: the model endpoint as seen from the host, and the bridge's Board gateway. */
function network(endpoints: Endpoints) {
  const requests: { url: string; authorization: string | null }[] = [];
  const gateway = [...(endpoints.gateway ?? [{ status: 200, actor: `${PRINCIPAL}+reviewer` }])];
  const doFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const authorization = new Headers(init?.headers).get("authorization");
    requests.push({ url, authorization });
    if (url === "http://127.0.0.1:8317/v1/models") {
      const models = endpoints.models ?? { anonymous: 401, withKey: 200 };
      if (models === "down") throw new TypeError("fetch failed");
      const status = authorization === `Bearer ${MODEL_KEY}` ? models.withKey : models.anonymous;
      return new Response("{}", { status });
    }
    if (url === `${BRIDGE}/api/board-gateway/me`) {
      const answer = gateway.length > 1 ? gateway.shift() : gateway[0];
      if (!answer || answer === "down") throw new TypeError("fetch failed");
      if (authorization !== `Bearer ${bridgeKey()}`) {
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
  return { doFetch, requests };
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
  } = {},
) {
  const { doFetch, requests } = network(options.endpoints ?? {});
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
  }));
}

/** Every answer as flags, so no question is asked. */
const flags = (extra: Partial<SetupAnswers> = {}): SetupAnswers => ({
  endpointUrl: ENDPOINT,
  keyFile,
  bridgeUrl: BRIDGE,
  projectId: PROJECT,
  verify: false,
  ...extra,
});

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
    expect(output).not.toContain(bridgeKey());
  });

  it("asks for what it cannot find, suggesting the local endpoint and reading the linked project", async () => {
    const { passed, asked } = await run(
      {},
      {
        // Endpoint URL (empty takes the suggestion), key file, bridge URL, run verify?
        script: ["", keyFile, BRIDGE, false],
        linkedProjectId: PROJECT,
      },
    );

    expect(passed).toBe(true);
    expect(asked).toHaveLength(4);
    expect(asked[0]).toContain(ENDPOINT);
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

describe("pnpm factory setup: the reviewer access key on the bridge", () => {
  it("shows the one Vercel command when the bridge rejects the key, then checks again", async () => {
    const { passed, output, asked, calls } = await run(flags(), {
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
    const { passed, calls } = await run(flags(), {
      endpoints: { gateway: [{ status: 401, reason: "missing or wrong reviewer access key" }] },
      script: [false],
    });

    expect(passed).toBe(false);
    expect(calls).not.toContain("start");
  });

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
    await run(flags());
    const key = bridgeKey();

    const { passed, output, asked, calls, requests } = await run({ verify: false });

    expect(passed).toBe(true);
    expect(asked).toEqual([]);
    expect(bridgeKey()).toBe(key);
    expect(output).toMatch(/✓ Model endpoint/);
    expect(output).toMatch(/✓ Bridge/);
    expect(requests.some((request) => request.url.endsWith("/api/board-gateway/me"))).toBe(true);
    expect(calls).toContain("start");
  });

  it("changes a step when a flag names a different value", async () => {
    await run(flags());

    const { passed } = await run(
      { bridgeUrl: BRIDGE, projectId: "prj_moved", verify: false },
      {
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
