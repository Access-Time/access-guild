import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  buildContextFiles,
  compose,
  type DockerContext,
  docker,
  execInReviewer,
  exportImageFilesystem,
} from "./docker.ts";
import { EveClient, type Turn } from "./eve-client.ts";
import { scanForSecrets } from "./secret-scan.ts";
import { type ComposeSettings, SECRET_FILES } from "./state.ts";

export const REVIEWER_IMAGE = "access-guild/reviewer:local";
const NODE_IMAGE =
  "node:24-bookworm-slim@sha256:dc26ae92c9fb15cf6b1d63e20f0944b2efe0f115b20e00be48fb23fceb061c54";
const HELLO = "hello world";
const PROXY_OWNERS = new Set(["openai", "codex"]);

export interface VerifyOptions {
  restart: boolean;
  providerFailure: boolean;
  evidenceDir: string | undefined;
}

interface Check {
  name: string;
  status: "PASS" | "FAIL";
  detail?: unknown;
}

interface ProxyProbe {
  missing: number;
  malformed: number;
  authorized: number;
  models: { id: string; owned_by?: string }[];
}

/** Probes the proxy from inside the reviewer container; prints statuses and model ids only. */
const PROXY_PROBE = `
import { readFileSync } from "node:fs";
const url = process.env.PROXY_BASE_URL + "/models";
const key = readFileSync(process.env.PROXY_KEY_FILE, "utf8").trim();
const status = async (headers) => (await fetch(url, { headers })).status;
const missing = await status({});
const malformed = await status({ authorization: "Bearer " + key.slice(0, -2) + "xx" });
const response = await fetch(url, { headers: { authorization: "Bearer " + key } });
const models = response.ok ? (await response.json()).data.map(({ id, owned_by }) => ({ id, owned_by })) : [];
console.log(JSON.stringify({ missing, malformed, authorized: response.status, models }));
`;

export class Acceptance {
  readonly checks: Check[] = [];
  private readonly ctx: DockerContext;
  private readonly settings: ComposeSettings;
  private readonly operator: EveClient;
  private readonly secrets: Record<string, string>;

  constructor(ctx: DockerContext, settings: ComposeSettings) {
    this.ctx = ctx;
    this.settings = settings;
    const read = (file: string) =>
      readFileSync(join(settings.FACTORY_STATE_DIR, file), "utf8").trim();
    const eveKey = read(SECRET_FILES.reviewerEveKey);
    this.secrets = {
      "reviewer operator key": eveKey,
      "proxy client key": read(SECRET_FILES.reviewerProxyKey),
    };
    this.operator = new EveClient(this.baseUrl, `Bearer ${eveKey}`);
  }

  get baseUrl(): string {
    return `http://127.0.0.1:${this.settings.REVIEWER_PORT}`;
  }

  private record(name: string, pass: boolean, detail?: unknown): boolean {
    const check: Check = { name, status: pass ? "PASS" : "FAIL" };
    if (detail !== undefined) check.detail = detail;
    this.checks.push(check);
    console.log(
      `${check.status}  ${name}${detail === undefined ? "" : `  ${JSON.stringify(detail)}`}`,
    );
    return pass;
  }

  async proxyAccess(model: string): Promise<boolean> {
    const probe = execInReviewer<ProxyProbe>(this.ctx, PROXY_PROBE);
    this.record("proxy rejects missing client key", probe.missing === 401, {
      status: probe.missing,
    });
    this.record("proxy rejects malformed client key", probe.malformed === 401, {
      status: probe.malformed,
    });
    const route = probe.models.find((entry) => entry.id === model);
    const routed = probe.authorized === 200 && !!route && PROXY_OWNERS.has(route.owned_by ?? "");
    this.record("proxy has authenticated provider route for selected model", routed, {
      status: probe.authorized,
      model,
      owner: route?.owned_by ?? null,
      hint: routed
        ? undefined
        : "Provider login missing or expired: run `pnpm factory login codex`.",
    });
    return routed;
  }

  async operatorAccess(): Promise<void> {
    const key = this.secrets["reviewer operator key"] ?? "";
    const attempts: [string, string | undefined][] = [
      ["missing operator credential", undefined],
      ["non-bearer operator credential", `Basic ${key}`],
      ["malformed operator credential", `Bearer ${key.slice(0, -2)}xx`],
      ["truncated operator credential", `Bearer ${key.slice(0, -1)}`],
    ];
    for (const [label, authorization] of attempts) {
      const status = await new EveClient(this.baseUrl, authorization).createSessionStatus(HELLO);
      this.record(`reviewer rejects ${label}`, status === 401, { status });
    }
  }

  async helloTurn(name: string, expectedModel: string): Promise<Turn> {
    const turn = await this.operator.readTurn(await this.operator.startTurn(HELLO));
    const pass =
      turn.outcome === "completed" &&
      turn.reply === "Hello world" &&
      turn.modelIds.length > 0 &&
      turn.modelIds.every((id) => id === `local-proxy/${expectedModel}`);
    this.record(name, pass, {
      sessionId: turn.sessionId,
      outcome: turn.outcome,
      reply: turn.reply,
      modelIds: turn.modelIds,
    });
    return turn;
  }

  async restartPreservesState(previous: Turn, model: string): Promise<Turn> {
    compose(this.ctx, ["restart", "proxy", "reviewer"]);
    await this.operator.waitReady();
    const replay = await this.operator.readTurn(previous.sessionId);
    this.record("session history readable after restart", replay.reply === previous.reply, {
      sessionId: replay.sessionId,
      outcome: replay.outcome,
      reply: replay.reply,
    });
    await this.proxyAccess(model);
    const after = await this.helloTurn("authenticated inference after restart", model);
    return after;
  }

  /** Points the reviewer at an unserved model and proves the failure surfaces unrouted. */
  async providerFailure(model: string): Promise<Turn> {
    const unavailable = "gpt-unavailable-factory-check";
    // Compose gives exported variables precedence over the generated .env. The model
    // is compiled into the image, so the check builds a temporary image and restores it.
    const upReviewer = () => compose(this.ctx, ["up", "-d", "--build", "--wait", "reviewer"]);
    process.env.REVIEWER_MODEL = unavailable;
    try {
      upReviewer();
      await this.operator.waitReady();
      const turn = await this.operator.readTurn(await this.operator.startTurn(HELLO));
      const pass =
        turn.outcome !== "completed" &&
        turn.reply === "" &&
        turn.modelIds.length > 0 &&
        turn.modelIds.every((id) => id === `local-proxy/${unavailable}`) &&
        turn.failures.some((failure) => failure.message.includes(unavailable));
      this.record("unavailable model fails visibly without fallback", pass, {
        sessionId: turn.sessionId,
        outcome: turn.outcome,
        modelIds: turn.modelIds,
        failures: turn.failures,
      });
      return turn;
    } finally {
      process.env.REVIEWER_MODEL = model;
      upReviewer();
      await this.operator.waitReady();
    }
  }

  runtimeHardening(): void {
    const id = compose(this.ctx, ["ps", "-q", "reviewer"]).trim();
    const [info] = JSON.parse(docker(this.ctx, ["inspect", id])) as {
      Config: { User: string };
      HostConfig: {
        Privileged: boolean;
        ReadonlyRootfs: boolean;
        CapDrop: string[] | null;
        SecurityOpt: string[] | null;
        Memory: number;
        NanoCpus: number;
        PidsLimit: number | null;
      };
      Mounts: { Type: string; Source: string; Destination: string }[];
    }[];
    if (!info) throw new Error("Reviewer container not found.");
    const mounts = info.Mounts.map((mount) => mount.Destination).sort();
    const forbidden = info.Mounts.filter(
      (mount) =>
        /docker\.sock/.test(mount.Source + mount.Destination) ||
        mount.Destination === "/root/.cli-proxy-api" ||
        /\/Users\/[^/]+\/?$|\/home\/[^/]+\/?$|\/\.(ssh|aws|config|codex|claude)\b/.test(
          mount.Source,
        ),
    );
    const host = info.HostConfig;
    this.record(
      "reviewer runs unprivileged with narrow mounts and limits",
      info.Config.User === "node" &&
        !host.Privileged &&
        host.ReadonlyRootfs &&
        (host.CapDrop ?? []).includes("ALL") &&
        (host.SecurityOpt ?? []).includes("no-new-privileges:true") &&
        host.Memory > 0 &&
        host.NanoCpus > 0 &&
        (host.PidsLimit ?? 0) > 0 &&
        forbidden.length === 0,
      {
        user: info.Config.User,
        readOnly: host.ReadonlyRootfs,
        mounts,
        forbidden: forbidden.length,
      },
    );
    const published = compose(this.ctx, ["ps", "--all", "--format", "json"])
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line)) as {
      Service: string;
      Publishers: { URL: string; PublishedPort: number }[] | null;
    }[];
    const exposures = published.flatMap((service) =>
      (service.Publishers ?? [])
        .filter((publisher) => publisher.PublishedPort > 0)
        .map((publisher) => `${service.Service}:${publisher.URL}:${publisher.PublishedPort}`),
    );
    this.record(
      "only the reviewer operator API is published, on loopback",
      exposures.length > 0 && exposures.every((entry) => entry.startsWith("reviewer:127.0.0.1:")),
      { exposures },
    );
  }

  buildContextIsAllowlisted(): void {
    const files = buildContextFiles(this.ctx, "agents/reviewer/Dockerfile", NODE_IMAGE);
    const leaked = files.filter(
      (file) =>
        !/^(package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|agents\/reviewer\/(package\.json|agent\/.+|src\/.+))$/.test(
          file,
        ) || /\.test\.ts$/.test(file),
    );
    this.record(
      "reviewer build context excludes state, env and unrelated files",
      files.length > 0 && leaked.length === 0,
      { files: files.length, unexpected: leaked },
    );
  }

  async imageHasNoSecrets(): Promise<void> {
    const { stream, done } = exportImageFilesystem(REVIEWER_IMAGE);
    const found = await scanForSecrets(stream as AsyncIterable<Buffer>, this.secrets);
    await done;
    this.record("reviewer image filesystem contains no runtime secrets", found.length === 0, {
      found,
    });
  }

  async writeEvidence(dir: string, turns: Turn[]): Promise<void> {
    const report = {
      generatedAt: new Date().toISOString(),
      model: this.settings.REVIEWER_MODEL,
      proxyAuthVolume: this.settings.PROXY_AUTH_VOLUME,
      reviewerImage: docker(this.ctx, [
        "image",
        "inspect",
        REVIEWER_IMAGE,
        "--format",
        "{{.Id}}",
      ]).trim(),
      dockerServer: docker(this.ctx, ["version", "--format", "{{.Server.Version}}"]).trim(),
      checks: this.checks,
      sessions: turns.map((turn, index) => ({
        file: `session-${index + 1}.ndjson`,
        sessionId: turn.sessionId,
        outcome: turn.outcome,
      })),
    };
    const files: [string, string][] = [
      ["acceptance.json", `${JSON.stringify(report, null, 2)}\n`],
      ...turns.map((turn, index): [string, string] => [
        `session-${index + 1}.ndjson`,
        `${turn.records.join("\n")}\n`,
      ]),
    ];
    const found = await scanForSecrets(
      (async function* () {
        for (const [, contents] of files) yield Buffer.from(`${contents}\0`);
      })(),
      this.secrets,
    );
    this.record("evidence contains no runtime secrets", found.length === 0, { found });
    if (found.length > 0) return;
    mkdirSync(dir, { recursive: true });
    report.checks = this.checks;
    files[0] = ["acceptance.json", `${JSON.stringify(report, null, 2)}\n`];
    for (const [name, contents] of files) writeFileSync(join(dir, name), contents);
    console.log(`Evidence written to ${dir}`);
  }

  get passed(): boolean {
    return this.checks.length > 0 && this.checks.every((check) => check.status === "PASS");
  }
}

export async function verify(
  ctx: DockerContext,
  settings: ComposeSettings,
  options: VerifyOptions,
): Promise<boolean> {
  const acceptance = new Acceptance(ctx, settings);
  const model = settings.REVIEWER_MODEL;
  console.log(`Reviewer ${acceptance.baseUrl}; selected model local-proxy/${model}`);
  await new EveClient(acceptance.baseUrl, undefined).waitReady();
  const turns: Turn[] = [];
  acceptance.runtimeHardening();
  await acceptance.operatorAccess();
  if (await acceptance.proxyAccess(model)) {
    const hello = await acceptance.helloTurn("authenticated Eve turn through proxy", model);
    turns.push(hello);
    if (options.restart) turns.push(await acceptance.restartPreservesState(hello, model));
    if (options.providerFailure) turns.push(await acceptance.providerFailure(model));
  }
  acceptance.buildContextIsAllowlisted();
  await acceptance.imageHasNoSecrets();
  if (options.evidenceDir) await acceptance.writeEvidence(options.evidenceDir, turns);
  console.log(acceptance.passed ? "Overall: PASS" : "Overall: FAIL");
  return acceptance.passed;
}
