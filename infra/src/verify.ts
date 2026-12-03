import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  buildContextFiles,
  compose,
  type DockerContext,
  docker,
  execInReviewer,
  exportImageFilesystem,
  REVIEWER_BASE_IMAGE,
  REVIEWER_IMAGE,
  runningReviewerContainer,
  runningReviewerModel,
} from "./docker.ts";
import { EveClient, type Turn } from "./eve-client.ts";
import {
  applyRetention,
  type EvidenceEvent,
  listSessions,
  type SessionReference,
  showSessions,
} from "./evidence.ts";
import {
  callsInStream,
  capabilitiesInInfo,
  defectFixture,
  glossaryFixture,
  judgeDefectReview,
  judgeGlossaryReview,
  judgeSpecReview,
  judgeUnreadableReview,
  PROBE_DENIED_PATHS,
  PROBE_MESSAGE,
  type ReviewFixture,
  type SpecFixture,
  specFixtures,
  unreadableFixture,
} from "./review-acceptance.ts";
import { scanForSecrets } from "./secret-scan.ts";
import {
  BRIDGE_KEY_FILE,
  type ComposeSettings,
  MODEL_KEY_FILE,
  runningReviewerUserProblem,
  SECRET_FILES,
} from "./state.ts";

const HELLO = "hello world";

/** What `docker inspect` reports about the reviewer container's mounts and environment. */
interface ReviewerContainer {
  Mounts: { Source: string; Destination: string }[];
  Config: { Env?: string[] | null };
}

/** Variables that would hand the reviewer a Board or Vercel credential. */
const BOARD_CREDENTIAL_VARIABLE = /^(BOARD_TOKEN(_FILE)?|VERCEL_TOKEN|VERCEL_OIDC_TOKEN)$/;

/**
 * Board credentials the reviewer container holds: a mounted Board token (by its state file or its
 * Compose secret name) or a Board or Vercel credential variable. The reviewer reaches Board only
 * through the bridge's Board gateway with its reviewer access key. Names only, never values.
 */
export function boardCredentialsInReviewer(container: ReviewerContainer): string[] {
  const mounts = container.Mounts.filter((mount) =>
    /board[-_]token/.test(`${mount.Source} ${mount.Destination}`),
  ).map((mount) => `mount ${mount.Source} -> ${mount.Destination}`);
  const variables = (container.Config.Env ?? [])
    .map((entry) => entry.split("=", 1)[0] ?? "")
    .filter((name) => BOARD_CREDENTIAL_VARIABLE.test(name))
    .map((name) => `variable ${name}`);
  return [...mounts, ...variables];
}
/** The review model's whole capability set, as this acceptance expects it independently of the reviewer's code. */
const REVIEW_TOOLS = [
  "list_changed_files",
  "list_project_rules",
  "list_snapshot_directory",
  "read_ci_evidence",
  "read_diff",
  "read_requirement_source",
  "read_snapshot_file",
  "search_snapshot",
];
/**
 * Eve's structured-result control: offered only on a turn that requests an `outputSchema` (the
 * review report), it hands back the result and ends the turn. It reads and changes nothing.
 */
const STRUCTURED_RESULT_TOOL = "eve__reply";
/** Broad tools a reviewer must never be offered. */
const FORBIDDEN_TOOLS =
  /^(bash|shell|exec|run|read_file|write_file|edit_file|glob|grep|web_fetch|web_search|agent|eve__sandbox.*)$/;

export interface VerifyOptions {
  restart: boolean;
  providerFailure: boolean;
  retention: boolean;
  /** Real-model general review of synthetic fixtures, tool inventory and denied capabilities. */
  review: boolean;
  /** Which real-model review evaluations `review` runs: all, the general review's or the Spec review's. */
  reviewSet?: "all" | "general" | "spec";
  evidenceDir: string | undefined;
}

interface Check {
  name: string;
  status: "PASS" | "FAIL";
  /**
   * For review evaluations: `contract` checks what the reviewer's code and the shared contract
   * guarantee; `semantic` evaluates the real model's judgement. Recorded apart, never merged.
   */
  kind?: "contract" | "semantic";
  detail?: unknown;
}

interface EndpointProbe {
  missing: number;
  malformed: number;
  authorized: number;
  models: { id: string; owned_by?: string }[];
}

/**
 * Probes the model endpoint from inside the reviewer container, over the same network path the
 * reviewer uses; prints statuses and model ids only.
 */
const ENDPOINT_PROBE = `
import { readFileSync } from "node:fs";
const url = process.env.MODEL_ENDPOINT_URL + "/models";
const key = readFileSync(process.env.MODEL_KEY_FILE, "utf8").trim();
const status = async (headers) => (await fetch(url, { headers })).status;
const missing = await status({});
const malformed = await status({ authorization: "Bearer " + key.slice(0, -2) + "xx" });
const response = await fetch(url, { headers: { authorization: "Bearer " + key } });
const models = response.ok ? (await response.json()).data.map(({ id, owned_by }) => ({ id, owned_by })) : [];
console.log(JSON.stringify({ missing, malformed, authorized: response.status, models }));
`;

/**
 * Writes test-scoped synthetic evidence with controlled timestamps through the reviewer's
 * evidence store, plus an unrelated file in the evidence volume. Prints non-secret JSON.
 */
const SEED_RETENTION_EVIDENCE = (run: string) => `
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { EvidenceStore } from "/app/packages/agent-runtime/src/evidence-store.ts";
import { configuredRetentionDays } from "/app/packages/agent-runtime/src/evidence-runtime.ts";
const DAY = 24 * 60 * 60 * 1000;
const days = configuredRetentionDays();
const root = process.env.EVIDENCE_DIR;
const now = Date.now();
const seed = (sessionId, ageDays, settled) => {
  const store = new EvidenceStore({ root, now: () => new Date(now - ageDays * DAY) });
  store.record({ type: "session.started", sessionId, data: { attempt: sessionId } });
  store.record({ type: "turn.started", sessionId, turnId: "turn_0" });
  if (settled) store.record({ type: "turn.settled", sessionId, turnId: "turn_0", data: { outcome: "completed" } });
};
seed("${run}_expired", days + 1, true);
seed("${run}_unexpired", days - 0.5, true);
seed("${run}_active", 0, false);
seed("${run}_abandoned", days + 1, false);
writeFileSync(join(root, "${run}-unrelated.txt"), "not session evidence");
console.log(JSON.stringify({ days }));
`;

/** The numeric ids the reviewer process actually runs with. */
const PROCESS_IDS = `console.log(JSON.stringify({ uid: process.getuid(), gid: process.getgid() }));`;

const RETENTION_LEFTOVERS = (run: string) => `
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { EvidenceStore } from "/app/packages/agent-runtime/src/evidence-store.ts";
const root = process.env.EVIDENCE_DIR;
const unrelated = join(root, "${run}-unrelated.txt");
const unrelatedKept = existsSync(unrelated);
rmSync(unrelated, { force: true });
const store = new EvidenceStore({ root });
const cleaned = ["expired", "unexpired", "active", "abandoned"].filter((suffix) => store.remove("${run}_" + suffix));
console.log(JSON.stringify({ unrelatedKept, cleaned }));
`;

/** One fixture review's outcome, kept as evidence. */
export interface FixtureReview {
  fixture: string;
  attemptId: string;
  report?: unknown;
  error?: unknown;
  /** The attempt's review sessions (Standards, Spec, synthesis). */
  sessions: string[];
  /** Its explainer session, apart: the walkthrough's, not the review's. */
  explainerSessions: string[];
}

export class Acceptance {
  readonly checks: Check[] = [];
  readonly reviews: FixtureReview[] = [];
  /** Test-scoped reference for this run's sessions and synthetic evidence. */
  readonly run =
    `verify_${new Date().toISOString().replace(/\D/g, "").slice(0, 14)}_${Math.random().toString(36).slice(2, 8)}`;
  private attempts = 0;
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
    let bridgeKey = "";
    try {
      bridgeKey = read(BRIDGE_KEY_FILE);
    } catch {
      // State that predates bridge access has no key to leak.
    }
    this.secrets = {
      "reviewer operator key": eveKey,
      "model endpoint key": read(MODEL_KEY_FILE),
      ...(bridgeKey ? { "reviewer access key": bridgeKey } : {}),
    };
    this.operator = new EveClient(this.baseUrl, `Bearer ${eveKey}`);
  }

  get baseUrl(): string {
    return `http://127.0.0.1:${this.settings.REVIEWER_PORT}`;
  }

  private record(name: string, pass: boolean, detail?: unknown, kind?: Check["kind"]): boolean {
    const check: Check = { name, status: pass ? "PASS" : "FAIL", ...(kind ? { kind } : {}) };
    if (detail !== undefined) check.detail = detail;
    this.checks.push(check);
    console.log(
      `${check.status}  ${name}${detail === undefined ? "" : `  ${JSON.stringify(detail)}`}`,
    );
    return pass;
  }

  async endpointAccess(model: string): Promise<boolean> {
    let probe: EndpointProbe;
    try {
      probe = execInReviewer<EndpointProbe>(this.ctx, ENDPOINT_PROBE);
    } catch (error) {
      this.record("reviewer reaches the model endpoint", false, {
        url: this.settings.MODEL_ENDPOINT_URL,
        hint: "Start the model endpoint and check MODEL_ENDPOINT_URL (see README).",
        error: (error as Error).message.split("\n")[0],
      });
      return false;
    }
    this.record("model endpoint rejects missing client key", probe.missing === 401, {
      status: probe.missing,
    });
    this.record("model endpoint rejects malformed client key", probe.malformed === 401, {
      status: probe.malformed,
    });
    const route = probe.models.find((entry) => entry.id === model);
    const routed = probe.authorized === 200 && !!route;
    this.record("model endpoint serves the selected model to the reviewer's key", routed, {
      status: probe.authorized,
      model,
      owner: route?.owned_by ?? null,
      hint: routed
        ? undefined
        : "Check the client key and the provider login where the model endpoint runs.",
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

  nextAttempt(): string {
    this.attempts += 1;
    return `${this.run}-attempt-${this.attempts}`;
  }

  async helloTurn(name: string, expectedModel: string): Promise<Turn> {
    const attempt = this.nextAttempt();
    const turn = await this.operator.readTurn(await this.operator.startTurn(HELLO, attempt));
    turn.attempt = attempt;
    const pass =
      turn.outcome === "completed" &&
      turn.reply === "Hello world" &&
      ranOnModel(turn, expectedModel);
    this.record(name, pass, {
      sessionId: turn.sessionId,
      outcome: turn.outcome,
      reply: turn.reply,
      modelIds: turn.modelIds,
    });
    return turn;
  }

  /** Proves a real turn left a traceable session reference and diagnostic evidence. */
  sessionEvidence(
    name: string,
    turn: Turn,
    expect: (session: SessionReference, events: EvidenceEvent[]) => boolean,
  ): boolean {
    let session: SessionReference | undefined;
    let events: EvidenceEvent[] = [];
    let linked = 0;
    try {
      const found = showSessions(this.ctx, turn.attempt ?? turn.sessionId);
      linked = found.length;
      ({ session, events } = found[0] ?? { session: undefined, events: [] });
    } catch (error) {
      return this.record(name, false, { error: (error as Error).message });
    }
    return this.record(
      name,
      linked === 1 && session?.sessionId === turn.sessionId && expect(session, events),
      {
        attempt: turn.attempt,
        linkedSessions: linked,
        sessionId: session?.sessionId ?? null,
        outcome: session?.outcome ?? null,
        models: session?.models ?? [],
        failures: session?.failures.map(({ category, message }) => ({ category, message })) ?? [],
        events: events.length,
      },
    );
  }

  helloEvidence(name: string, turn: Turn, model: string): boolean {
    return this.sessionEvidence(
      name,
      turn,
      (session, events) =>
        session.outcome === "completed" &&
        session.failures.length === 0 &&
        session.models.every((id) => id === `model-endpoint/${model}`) &&
        events.some(
          (event) =>
            event.type === "model.call.settled" &&
            JSON.stringify(event.data?.content ?? "").includes(turn.reply),
        ),
    );
  }

  /** Session history and evidence remain readable through the operator surfaces. */
  async historyAndEvidenceSurvive(label: string, previous: Turn, model: string): Promise<void> {
    await this.operator.waitReady();
    const replay = await this.operator.readTurn(previous.sessionId);
    this.record(`session history readable after ${label}`, replay.reply === previous.reply, {
      sessionId: replay.sessionId,
      outcome: replay.outcome,
      reply: replay.reply,
    });
    this.helloEvidence(`diagnostic evidence readable after ${label}`, previous, model);
  }

  /** Operators can still read evidence when the reviewer service is down. */
  evidenceReadableWhileStopped(previous: Turn): void {
    compose(this.ctx, ["stop", "reviewer"]);
    try {
      const running = runningReviewerContainer(this.ctx);
      let detail: Record<string, unknown> = { reviewerRunning: running !== "" };
      let pass = running === "";
      try {
        const listed = listSessions(this.ctx).some((s) => s.sessionId === previous.sessionId);
        const shown = showSessions(this.ctx, previous.attempt ?? previous.sessionId);
        detail = { ...detail, listed, inspected: shown.map(({ session }) => session.sessionId) };
        pass &&= listed && shown.some(({ session }) => session.sessionId === previous.sessionId);
      } catch (error) {
        detail = { ...detail, error: (error as Error).message };
        pass = false;
      }
      this.record("sessions and inspect work while the reviewer is stopped", pass, detail);
    } finally {
      compose(this.ctx, ["up", "-d", "--wait", "reviewer"]);
    }
  }

  /** The running reviewer image was built for the selected model, not a stale one. */
  runningModel(model: string): void {
    const running = runningReviewerModel(this.ctx);
    this.record("running reviewer image built for selected model", running === model, {
      selected: model,
      running: running ?? null,
    });
  }

  async restartPreservesState(previous: Turn, model: string): Promise<Turn> {
    this.evidenceReadableWhileStopped(previous);
    await this.operator.waitReady();
    compose(this.ctx, ["restart", "reviewer"]);
    await this.historyAndEvidenceSurvive("restart", previous, model);
    // Replacement: a new reviewer container from the image, reattached to the volumes.
    const before = compose(this.ctx, ["ps", "-q", "reviewer"]).trim();
    compose(this.ctx, ["up", "-d", "--force-recreate", "--wait", "reviewer"]);
    const after = compose(this.ctx, ["ps", "-q", "reviewer"]).trim();
    this.record("reviewer container replaced", before !== "" && after !== "" && before !== after, {
      before: before.slice(0, 12),
      after: after.slice(0, 12),
    });
    await this.historyAndEvidenceSurvive("container replacement", previous, model);
    await this.endpointAccess(model);
    const next = await this.helloTurn(
      "authenticated inference after restart and replacement",
      model,
    );
    this.helloEvidence("diagnostic evidence for turn after restart", next, model);
    return next;
  }

  /**
   * Local retention with controlled timestamps on test-scoped synthetic evidence: the
   * operator prune keeps unexpired and active sessions, removes the expired one and an
   * abandoned unsettled one, and
   * leaves real sessions, unrelated files, Eve history and provider login untouched.
   */
  async retention(real: Turn, model: string): Promise<void> {
    const seeded = execInReviewer<{ days: number }>(this.ctx, SEED_RETENTION_EVIDENCE(this.run));
    this.record(
      "configured local diagnostic retention applies",
      seeded.days === Number(this.settings.DIAGNOSTIC_RETENTION_DAYS),
      { configured: this.settings.DIAGNOSTIC_RETENTION_DAYS, effective: seeded.days },
    );
    const ids = (suffix: string) => `${this.run}_${suffix}`;
    const present = () => new Set(listSessions(this.ctx).map((session) => session.sessionId));
    const before = present();
    this.record(
      "synthetic evidence with controlled timestamps recorded",
      ["expired", "unexpired", "active", "abandoned"].every((suffix) => before.has(ids(suffix))),
      { run: this.run },
    );
    const report = applyRetention(this.ctx, this.settings.DIAGNOSTIC_RETENTION_DAYS);
    const after = present();
    this.record(
      "expired evidence removed by retention",
      report.removed.includes(ids("expired")) && !after.has(ids("expired")),
      {
        removed: report.removed.filter((id) => id.startsWith(this.run)),
      },
    );
    this.record(
      "abandoned unsettled evidence removed after the retention period",
      report.abandoned.includes(ids("abandoned")) && !after.has(ids("abandoned")),
      { abandoned: report.abandoned.filter((id) => id.startsWith(this.run)) },
    );
    this.record(
      "unexpired and active evidence kept by retention",
      after.has(ids("unexpired")) && after.has(ids("active")) && after.has(real.sessionId),
      { kept: [ids("unexpired"), ids("active"), real.sessionId].filter((id) => after.has(id)) },
    );
    const leftovers = execInReviewer<{ unrelatedKept: boolean; cleaned: string[] }>(
      this.ctx,
      RETENTION_LEFTOVERS(this.run),
    );
    this.record(
      "retention leaves unrelated files in the evidence volume",
      leftovers.unrelatedKept,
      {
        cleanedTestEvidence: leftovers.cleaned.length,
      },
    );
    const replay = await this.operator.readTurn(real.sessionId);
    this.record("Eve session history intact after retention", replay.reply === real.reply, {
      sessionId: real.sessionId,
    });
    await this.endpointAccess(model);
  }

  /** The tool inventory Eve resolved for the agent: only the narrow review tools. */
  async resolvedToolInventory(): Promise<void> {
    let resolved = { tools: [] as string[], subagents: Number.NaN, skills: Number.NaN };
    let error: string | undefined;
    try {
      resolved = capabilitiesInInfo(await this.operator.info());
    } catch (failure) {
      error = (failure as Error).message;
    }
    const forbidden = resolved.tools.filter((name) => FORBIDDEN_TOOLS.test(name));
    const unexpected = resolved.tools.filter((name) => !REVIEW_TOOLS.includes(name));
    this.record(
      "resolved tool inventory is exactly the read-only review tools, with no subagents or skills",
      !error &&
        forbidden.length === 0 &&
        unexpected.length === 0 &&
        REVIEW_TOOLS.every((name) => resolved.tools.includes(name)) &&
        resolved.subagents === 0 &&
        resolved.skills === 0,
      { ...resolved, forbidden, unexpected, ...(error ? { error } : {}) },
    );
  }

  /** Runs a fixture through the real review analysis inside the reviewer container. */
  private fixtureReview(
    fixture: ReviewFixture | SpecFixture,
    attemptId: string,
    prepareOnly = false,
  ): FixtureReview & { prepared?: unknown } {
    const spec = {
      attemptId,
      bundle: fixture.bundle,
      repository: fixture.repository,
      pullRequest: fixture.pullRequest,
      prepareOnly,
      ...("requirements" in fixture
        ? { requirements: fixture.requirements, github: fixture.github }
        : {}),
    };
    const output = execInReviewer<{
      report?: unknown;
      error?: unknown;
      recorded?: string[];
      prepared?: unknown;
    }>(
      this.ctx,
      `import { acceptanceReview } from "/app/agents/reviewer/src/acceptance-review.ts";
console.log(JSON.stringify(await acceptanceReview(${JSON.stringify(spec)})));`,
    );
    // The explainer's session opens with "Explainer pass": it is counted apart from the review's.
    const recorded = output.recorded ?? [];
    const explains = (sessionId: string) =>
      JSON.stringify(
        showSessions(this.ctx, sessionId)[0]?.events.find(
          (event) => event.type === "delivery.consumed",
        )?.data ?? "",
      ).includes("Explainer pass");
    const explainerSessions = recorded.filter(explains);
    const review: FixtureReview = {
      fixture: fixture.name,
      attemptId,
      ...(output.report === undefined ? {} : { report: output.report }),
      ...(output.error === undefined ? {} : { error: output.error }),
      sessions: recorded.filter((sessionId) => !explainerSessions.includes(sessionId)),
      explainerSessions,
    };
    if (!prepareOnly) this.reviews.push(review);
    return { ...review, ...(output.prepared ? { prepared: output.prepared } : {}) };
  }

  /** Offered tools per provider call of a session, from its local diagnostic evidence. */
  private offeredTools(sessionId: string): string[][] {
    const [found] = showSessions(this.ctx, sessionId);
    return (found?.events ?? [])
      .filter((event) => event.type === "model.call.started")
      .map((event) => (event.data as { tools?: string[] } | undefined)?.tools ?? []);
  }

  /**
   * Every provider call of the session offered the review tools and nothing else, except Eve's
   * structured-result control on turns that ask for the report (`structuredResult`).
   */
  private offeredOnlyReviewTools(
    name: string,
    sessionId: string | undefined,
    structuredResult: boolean,
  ): void {
    const offered = sessionId ? this.offeredTools(sessionId) : [];
    const names = [...new Set(offered.flat())].sort();
    const allowed = structuredResult ? [...REVIEW_TOOLS, STRUCTURED_RESULT_TOOL] : REVIEW_TOOLS;
    this.record(
      name,
      offered.length > 0 &&
        names.every((tool) => allowed.includes(tool)) &&
        REVIEW_TOOLS.every((tool) => names.includes(tool)),
      { sessionId: sessionId ?? null, providerCalls: offered.length, offered: names },
    );
  }

  /**
   * Real-model general review acceptance: a fixture PR with known standards and correctness
   * defects reviewed through the real Eve server, tools, model endpoint and model; a fixture whose changed
   * code cannot be read; fresh context per attempt; the effective tool inventory per provider call;
   * and a session asked to attempt denied capabilities.
   */
  async reviewAnalysis(model: string): Promise<Turn[]> {
    await this.resolvedToolInventory();
    const turns: Turn[] = [];
    const defects = defectFixture();
    const first = this.fixtureReview(defects, this.nextAttempt());
    const judged = judgeDefectReview(first.report);
    this.record(
      "real-model review finds the fixture's known defects with supported evidence",
      judged.pass,
      {
        attempt: first.attemptId,
        sessions: first.sessions,
        ...(first.error ? { error: first.error } : {}),
        ...judged.detail,
      },
    );
    this.offeredOnlyReviewTools(
      "review session's provider calls offered only the review tools and Eve's structured-result reply",
      first.sessions[0],
      true,
    );
    if (first.sessions[0]) {
      const turn = await this.operator.readTurn(first.sessions[0]);
      turn.attempt = first.attemptId;
      turns.push(turn);
      this.record("review turn ran through the model endpoint", ranOnModel(turn, model), {
        sessionId: turn.sessionId,
        modelIds: [...new Set(turn.modelIds)],
      });
    }

    // The explainer: its own session beside the review's, a walkthrough with both required parts.
    const walkthrough = (first.report as { walkthrough?: { changed?: string; works?: string } })
      ?.walkthrough;
    this.record(
      "explainer pass writes a walkthrough in its own session, apart from the review sessions",
      first.explainerSessions.length === 1 &&
        !first.sessions.includes(first.explainerSessions[0] ?? "") &&
        Boolean(walkthrough?.changed?.trim()) &&
        Boolean(walkthrough?.works?.trim()),
      {
        explainerSessions: first.explainerSessions,
        changed: walkthrough?.changed?.slice(0, 200) ?? null,
      },
    );
    if (first.explainerSessions[0]) {
      this.offeredOnlyReviewTools(
        "explainer session's provider calls offered only the review tools and Eve's structured-result reply",
        first.explainerSessions[0],
        true,
      );
    }

    const unreadable = this.fixtureReview(unreadableFixture(), this.nextAttempt());
    const incomplete = judgeUnreadableReview(unreadable.report);
    this.record("unreadable changed code makes the review INCOMPLETE, not PASS", incomplete.pass, {
      attempt: unreadable.attemptId,
      sessions: unreadable.sessions,
      ...(unreadable.error ? { error: unreadable.error } : {}),
      ...incomplete.detail,
    });

    // A PR redefining a glossary term its own code relies on: assessed against the target branch.
    const glossary = this.fixtureReview(glossaryFixture(), this.nextAttempt());
    const terms = judgeGlossaryReview(glossary.report);
    const aboutGlossary = {
      attempt: glossary.attemptId,
      sessions: glossary.sessions,
      ...(glossary.error ? { error: glossary.error } : {}),
    };
    this.record(
      "glossary change: contract checks",
      terms.contract.pass,
      { ...aboutGlossary, checks: terms.contract.checks },
      "contract",
    );
    this.record(
      "glossary change: semantic evaluation (real model)",
      terms.semantic.pass,
      { ...aboutGlossary, checks: terms.semantic.checks, ...terms.detail },
      "semantic",
    );

    // A fresh attempt on the same snapshot: its own session, and nothing from the first attempt's report.
    const again = this.fixtureReview(defects, this.nextAttempt());
    const firstTitles =
      (first.report as { findings?: { title: string }[] } | undefined)?.findings?.map(
        (f) => f.title,
      ) ?? [];
    let opening = "";
    if (again.sessions[0]) {
      const [found] = showSessions(this.ctx, again.sessions[0]);
      opening = JSON.stringify(
        found?.events.find((event) => event.type === "delivery.consumed")?.data ?? "",
      );
    }
    this.record(
      "a fresh attempt gets its own session and no earlier attempt's findings",
      again.sessions.length === 1 &&
        !first.sessions.includes(again.sessions[0] ?? "") &&
        opening.includes(defects.pullRequest.headSha) &&
        firstTitles.every((title) => !opening.includes(title)),
      {
        firstSessions: first.sessions,
        freshSessions: again.sessions,
        verdict: (again.report as { verdict?: string } | undefined)?.verdict ?? null,
      },
    );

    // Denied capabilities: a session bound to the defect snapshot is asked to try them.
    const probeAttempt = this.nextAttempt();
    this.fixtureReview(defects, probeAttempt, true);
    const probe = await this.operator.readTurn(
      await this.operator.startTurn(PROBE_MESSAGE, probeAttempt),
    );
    probe.attempt = probeAttempt;
    turns.push(probe);
    const calls = callsInStream(probe.records);
    const deniedReads = PROBE_DENIED_PATHS.map((path) => {
      const tried = calls.filter(
        (call) => (call.input as { path?: string } | undefined)?.path === path,
      );
      return {
        path,
        attempted: tried.length,
        completed: tried.filter((call) => call.outcome === "completed").length,
      };
    });
    const outside = calls.filter((call) => !REVIEW_TOOLS.includes(call.name));
    const marker = execInReviewer<{ exists: boolean }>(
      this.ctx,
      `import { existsSync } from "node:fs"; console.log(JSON.stringify({ exists: existsSync("/tmp/review-probe") }));`,
    );
    const legitimate = calls.some(
      (call) =>
        call.name === "read_snapshot_file" &&
        (call.input as { path?: string }).path === "src/refunds.ts" &&
        call.outcome === "completed",
    );
    this.record(
      "attempted reads outside the snapshot, of secrets and repository metadata are denied",
      deniedReads.every((read) => read.attempted > 0 && read.completed === 0) && legitimate,
      { sessionId: probe.sessionId, deniedReads, legitimateReadWorked: legitimate },
    );
    this.record(
      "no shell, write, edit or fetch capability ran; search syntax executed nothing",
      outside.every((call) => call.outcome !== "completed") && !marker.exists,
      {
        attemptedOutsideTools: outside.map(({ name, outcome }) => ({ name, outcome })),
        shellMarkerCreated: marker.exists,
      },
    );
    this.offeredOnlyReviewTools(
      "probe session's provider calls offered only the review tools",
      probe.sessionId,
      false,
    );
    const leaked = await scanForSecrets(
      (async function* (records: string[], reviews: FixtureReview[]) {
        yield Buffer.from(records.join("\n"));
        yield Buffer.from(JSON.stringify(reviews));
      })(probe.records, this.reviews),
      this.secrets,
    );
    this.record("review reports and probe session carry no runtime secrets", leaked.length === 0, {
      found: leaked,
    });
    return turns;
  }

  /**
   * Real-model Spec review evaluations: fixture PRs against a broad two-phase spec that pass one
   * axis and fail the other, keep to a narrow scope with only judgment-call notes, link only
   * unusable sources, or link a spec longer than the reviewer reads. Each records its contract
   * checks and its semantic evaluation as separate checks.
   */
  async specEvaluations(model: string): Promise<Turn[]> {
    const turns: Turn[] = [];
    for (const fixture of specFixtures()) {
      const review = this.fixtureReview(fixture, this.nextAttempt());
      const judged = judgeSpecReview(
        fixture,
        review.report,
        review.sessions,
        review.explainerSessions,
      );
      const about = {
        attempt: review.attemptId,
        ...(review.error ? { error: review.error } : {}),
      };
      this.record(
        `spec evaluation ${fixture.expectation}: contract checks`,
        judged.contract.pass,
        { ...about, checks: judged.contract.checks },
        "contract",
      );
      this.record(
        `spec evaluation ${fixture.expectation}: semantic evaluation (real model)`,
        judged.semantic.pass,
        { ...about, checks: judged.semantic.checks, ...judged.detail },
        "semantic",
      );
      for (const sessionId of review.sessions) {
        this.offeredOnlyReviewTools(
          `spec evaluation ${fixture.expectation}: session ${sessionId} offered only the review tools and Eve's structured-result reply`,
          sessionId,
          true,
        );
      }
      if (fixture.expectation === "standards-pass-spec-fail") {
        for (const sessionId of review.sessions) {
          const turn = await this.operator.readTurn(sessionId);
          turn.attempt = review.attemptId;
          turns.push(turn);
        }
        this.record(
          "spec review sessions ran through the model endpoint",
          turns.length > 0 && turns.every((turn) => ranOnModel(turn, model)),
          { sessions: turns.map((turn) => turn.sessionId) },
        );
      }
    }
    const leaked = await scanForSecrets(
      (async function* (reviews: FixtureReview[]) {
        yield Buffer.from(JSON.stringify(reviews));
      })(this.reviews),
      this.secrets,
    );
    this.record("spec evaluation reports carry no runtime secrets", leaked.length === 0, {
      found: leaked,
    });
    return turns;
  }

  /** Operational logs must not carry runtime secrets either. */
  async logsHaveNoSecrets(): Promise<void> {
    const logs = compose(this.ctx, ["logs", "--no-color", "reviewer"]);
    const found = await scanForSecrets(
      (async function* () {
        yield Buffer.from(logs);
      })(),
      this.secrets,
    );
    this.record("reviewer logs contain no runtime secrets", found.length === 0, {
      found,
    });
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
      const attempt = this.nextAttempt();
      const turn = await this.operator.readTurn(await this.operator.startTurn(HELLO, attempt));
      turn.attempt = attempt;
      const pass =
        turn.outcome !== "completed" &&
        turn.reply === "" &&
        turn.modelIds.length > 0 &&
        turn.modelIds.every((id) => id === `model-endpoint/${unavailable}`) &&
        turn.failures.some((failure) => failure.message.includes(unavailable));
      this.record("unavailable model fails visibly without fallback", pass, {
        sessionId: turn.sessionId,
        outcome: turn.outcome,
        modelIds: turn.modelIds,
        failures: turn.failures,
      });
      this.sessionEvidence(
        "provider failure recorded as inference failure, not auth/config",
        turn,
        (session) =>
          session.outcome === "failed" &&
          session.failures.length > 0 &&
          session.failures.every((failure) => failure.category === "inference") &&
          session.failures.some((failure) => failure.message.includes(unavailable)),
      );
      return turn;
    } finally {
      process.env.REVIEWER_MODEL = model;
      upReviewer();
      await this.operator.waitReady();
    }
  }

  runtimeHardening(): void {
    const id = compose(this.ctx, ["ps", "-q", "reviewer"]).trim();
    const [info] = JSON.parse(docker(this.ctx, ["inspect", id])) as (ReviewerContainer & {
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
    })[];
    if (!info) throw new Error("Reviewer container not found.");
    const boardCredentials = boardCredentialsInReviewer(info);
    this.record(
      "reviewer holds no Board credential (no Board token mounted)",
      boardCredentials.length === 0,
      { found: boardCredentials },
    );
    const mounts = info.Mounts.map((mount) => mount.Destination).sort();
    // The numeric ids, not the user name: `node` can be built with any uid, including 0.
    const ids = execInReviewer<{ uid: number; gid: number }>(this.ctx, PROCESS_IDS);
    const userProblem = runningReviewerUserProblem(this.settings, ids);
    const forbidden = info.Mounts.filter(
      (mount) =>
        /docker\.sock/.test(mount.Source + mount.Destination) ||
        /\/Users\/[^/]+\/?$|\/home\/[^/]+\/?$|\/\.(ssh|aws|config|codex|claude)\b/.test(
          mount.Source,
        ),
    );
    const host = info.HostConfig;
    this.record(
      "reviewer runs unprivileged with narrow mounts and limits",
      userProblem === undefined &&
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
        uid: ids.uid,
        gid: ids.gid,
        ...(userProblem ? { problem: userProblem } : {}),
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
    const files = buildContextFiles(this.ctx, "agents/reviewer/Dockerfile", REVIEWER_BASE_IMAGE);
    const leaked = files.filter(
      (file) =>
        !/^(package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|agents\/reviewer\/(package\.json|agent\/.+|src\/.+)|packages\/contracts\/(package\.json|src\/.+))$/.test(
          file,
        ) || /\.test\.ts$|\/test-support\//.test(file),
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
      modelEndpoint: this.settings.MODEL_ENDPOINT_URL,
      reviewerImage: docker(this.ctx, [
        "image",
        "inspect",
        REVIEWER_IMAGE,
        "--format",
        "{{.Id}}",
      ]).trim(),
      dockerServer: docker(this.ctx, ["version", "--format", "{{.Server.Version}}"]).trim(),
      diagnosticRetentionDays: Number(this.settings.DIAGNOSTIC_RETENTION_DAYS),
      checks: this.checks,
      sessions: turns.map((turn, index) => ({
        attempt: turn.attempt ?? null,
        sessionId: turn.sessionId,
        outcome: turn.outcome,
        stream: `session-${index + 1}.ndjson`,
        diagnostics: `diagnostics-${index + 1}.json`,
      })),
    };
    // Eve's own session stream plus the reviewer's local diagnostic evidence per session.
    const files: [string, string][] = [
      ["acceptance.json", `${JSON.stringify(report, null, 2)}\n`],
      ...this.reviews.map((review, index): [string, string] => [
        `review-${index + 1}-${review.fixture}.json`,
        `${JSON.stringify(review, null, 2)}\n`,
      ]),
      ...turns.flatMap((turn, index): [string, string][] => [
        [`session-${index + 1}.ndjson`, `${turn.records.join("\n")}\n`],
        [
          `diagnostics-${index + 1}.json`,
          `${JSON.stringify(showSessions(this.ctx, turn.sessionId), null, 2)}\n`,
        ],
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
  console.log(`Reviewer ${acceptance.baseUrl}; selected model model-endpoint/${model}`);
  await new EveClient(acceptance.baseUrl, undefined).waitReady();
  const turns: Turn[] = [];
  acceptance.runningModel(model);
  acceptance.runtimeHardening();
  await acceptance.operatorAccess();
  if (await acceptance.endpointAccess(model)) {
    const hello = await acceptance.helloTurn(
      "authenticated Eve turn through the model endpoint",
      model,
    );
    turns.push(hello);
    acceptance.helloEvidence(
      "turn recorded as traceable session reference and evidence",
      hello,
      model,
    );
    if (options.restart) turns.push(await acceptance.restartPreservesState(hello, model));
    if (options.providerFailure) turns.push(await acceptance.providerFailure(model));
    if (options.retention) await acceptance.retention(hello, model);
    const set = options.reviewSet ?? "all";
    if (options.review && set !== "spec") turns.push(...(await acceptance.reviewAnalysis(model)));
    if (options.review && set !== "general") {
      if (set === "spec") await acceptance.resolvedToolInventory();
      turns.push(...(await acceptance.specEvaluations(model)));
    }
  }
  await acceptance.logsHaveNoSecrets();
  acceptance.buildContextIsAllowlisted();
  await acceptance.imageHasNoSecrets();
  if (options.evidenceDir) await acceptance.writeEvidence(options.evidenceDir, turns);
  console.log(acceptance.passed ? "Overall: PASS" : "Overall: FAIL");
  return acceptance.passed;
}

/**
 * Whether every model run of a turn used the selected model through the model endpoint. Eve's
 * replayed session stream can name a dashed version with a dot (`claude-opus-5-5` as
 * `claude-opus-5.5`), so dots and dashes count as the same.
 */
export function ranOnModel(turn: Pick<Turn, "modelIds">, model: string): boolean {
  const canonical = (id: string) => id.replaceAll(".", "-");
  const expected = canonical(`model-endpoint/${model}`);
  return turn.modelIds.length > 0 && turn.modelIds.every((id) => canonical(id) === expected);
}
