import { createHmac, randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseReviewTaskText, type ReviewRequest } from "@access-guild/contracts";
import { SUPERSEDED_BY_LABEL } from "@access-guild/contracts/review-task";
import { RECONCILE_CRON } from "@access-guild/github/reconcile-schedule";
import { type Board, BoardError, type ThreadSummaryView } from "@vercel/board";
import { type GatewayClaim, reviewerGateway } from "./board-gateway-client.ts";

/**
 * Hosted acceptance of GitHub review intake: run by the operator against the deployed bridge
 * and the team's Board. It never prints the webhook secret; synthetic deliveries it signs are
 * labelled with its own delivery ids so they are distinguishable from GitHub's.
 */
export interface BridgeAcceptanceOptions {
  /** Deployed webhook URL, e.g. https://<project>.vercel.app/api/github/webhook. */
  url: string;
  /** Enabled repository and an open, non-draft PR opened after the App was installed. */
  repository: string;
  pr: number;
  /** Operator-held copy of the App's webhook secret, used only to sign acceptance deliveries. */
  webhookSecret: string;
  channel: string;
  /** Exact Board principal of the bridge deployment, e.g. vercel:project:prj_…:production. */
  producer: string;
  /** Seconds to wait for the task GitHub's own delivery created. */
  waitSeconds: number;
  draftPr?: number;
  forkPr?: number;
  disallowedRepository?: string;
  /**
   * The operator pushed a commit to the PR after it was admitted, so GitHub's own `synchronize`
   * delivery must have superseded the older head's tasks.
   */
  expectSupersession?: boolean;
  /**
   * Check manual re-review: before the run, after the PR's latest push, an account with write
   * access commented `@reviewer review` on the PR, so GitHub's own `issue_comment` delivery
   * admitted a task for the current head.
   */
  manual?: boolean;
  /** An existing account with at most read access, whose (synthetic) command must be refused. */
  readOnlyCaller?: string;
  /** Check recovery of intake GitHub never delivered. */
  recovery?: RecoveryOptions;
  /** Check the reviewer's repository access for the admitted task while it is claimed. */
  repositoryAccess?: RepositoryAccessCheck;
  evidenceDir?: string;
}

/**
 * Recovery exercise: before the run, with the App's webhook inactive (or the bridge
 * redeploying), the operator opened a non-draft PR in the repository, then made the webhook
 * active again. Only reconciliation can admit it.
 */
export interface RecoveryOptions {
  /** Deployed reconciliation URL, e.g. https://<project>.vercel.app/api/github/reconcile. */
  url: string;
  /** Operator-held copy of the bridge project's `CRON_SECRET`. */
  cronSecret: string;
  /** The PR opened while webhook delivery was off. */
  missedPr: number;
  /** Seconds to wait for a scheduled run to recover it; runs come every five minutes. */
  scheduleWaitSeconds: number;
}

/**
 * Repository access exercise: the reviewer claims the admitted task through the deployed
 * bridge's Board gateway, then asks its repository-access route for access, both with the
 * reviewer access key the reviewer holds (the bridge project's `REVIEWER_ACCESS_KEY`).
 */
export interface RepositoryAccessCheck {
  /** e.g. https://<project>.vercel.app/api/github/repository-access */
  url: string;
  /** The Board gateway, e.g. https://<project>.vercel.app/api/board */
  gatewayUrl: string;
  /** The reviewer access key; never printed or written to evidence. */
  key: string;
  /** GitHub's API, where the granted token is tried; default https://api.github.com. */
  githubApiUrl?: string;
}

/** One PR as a reconciliation run reports it. */
export interface ReconciledPullRequest {
  repository: string;
  pr: number;
  outcome: string;
  taskId?: string;
  reason?: string;
}

export interface ReconciliationRun {
  status: number;
  outcome: string | undefined;
  scan?: { total: number; from: number; visited: number; next: number; unreached?: number };
  repositories: { repository: string; outcome: string; reason?: string }[];
  pullRequests: ReconciledPullRequest[];
}

/**
 * Runs reconciliation on demand over every enabled repository's open PRs, one window after
 * another from the start of the list, as the operator does when enabling or recovering the
 * bridge. Never prints the secret.
 */
export async function reconcileOnDemand(
  url: string,
  cronSecret: string,
  doFetch: typeof fetch = fetch,
): Promise<ReconciliationRun[]> {
  const runs: ReconciliationRun[] = [];
  let from = 0;
  do {
    const target = new URL(url);
    target.searchParams.set("from", String(from));
    const response = await doFetch(target, {
      method: "POST",
      headers: { authorization: `Bearer ${cronSecret}` },
    });
    let json: Partial<ReconciliationRun> = {};
    try {
      json = (await response.json()) as Partial<ReconciliationRun>;
    } catch {}
    const run: ReconciliationRun = {
      status: response.status,
      outcome: json.outcome,
      ...(json.scan ? { scan: json.scan } : {}),
      repositories: json.repositories ?? [],
      pullRequests: json.pullRequests ?? [],
    };
    runs.push(run);
    // Stop on a run that did not scan, or that stopped short of its window.
    if (!run.scan || run.scan.unreached) break;
    from = run.scan.next;
  } while (from !== 0 && runs.length < 100);
  return runs;
}

export interface BridgeAcceptanceDependencies {
  /** The operator's handle on the team Board (their Vercel login), never the bridge's. */
  board: Board;
  /** Whether the Docker reviewer is running; admission must not depend on it. */
  reviewerRunning: () => boolean;
  /**
   * Cron jobs registered for the project's production deployment as Vercel reports them, or
   * null when they could not be read. Needed with `recovery`.
   */
  deployedCrons?: () => Promise<{ path: string; schedule: string }[] | null>;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  /** Milliseconds clock timing deliveries against GitHub's deadline. */
  now?: () => number;
}

/** GitHub fails a webhook delivery the bridge has not answered within 10 seconds. */
const GITHUB_DELIVERY_DEADLINE_MS = 10_000;

/** A signed acceptance delivery that admitted or found a task, as timed by the operator. */
interface TimedDelivery {
  deliveryId: string;
  event: string;
  status: number;
  outcome: unknown;
  taskId: unknown;
  durationMs: number;
}

interface Check {
  name: string;
  status: "PASS" | "FAIL";
  detail?: unknown;
}

export async function bridgeAcceptance(
  options: BridgeAcceptanceOptions,
  deps: BridgeAcceptanceDependencies,
): Promise<boolean> {
  const checks: Check[] = [];
  const doFetch = deps.fetch ?? fetch;
  const sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const now = deps.now ?? (() => performance.now());
  const timed: TimedDelivery[] = [];
  const record = (name: string, pass: boolean, detail?: unknown) => {
    checks.push({
      name,
      status: pass ? "PASS" : "FAIL",
      ...(detail === undefined ? {} : { detail }),
    });
    console.log(
      `${pass ? "PASS" : "FAIL"}  ${name}${detail === undefined ? "" : `  ${JSON.stringify(detail)}`}`,
    );
    return pass;
  };
  const tasksFor = async (repository: string, pr: number): Promise<ThreadSummaryView[]> =>
    (
      await deps.board.tasks.list({
        channel: options.channel,
        state: "all",
        label: { kind: "review", repository, pr: String(pr) },
      })
    ).tasks;
  const deliver = async (
    body: string,
    signature: string | null,
    deliveryId = randomUUID(),
    event = "pull_request",
  ) => {
    const headers: Record<string, string> = {
      "content-type": "application/json",
      "x-github-event": event,
      "x-github-delivery": `acceptance-${deliveryId}`,
    };
    if (signature !== null) headers["x-hub-signature-256"] = signature;
    // Timed to the full answer, as GitHub times a delivery against its deadline.
    const started = now();
    const response = await doFetch(options.url, { method: "POST", headers, body });
    const text = await response.text();
    const durationMs = Math.round(now() - started);
    let json: Record<string, unknown> | null = null;
    try {
      json = JSON.parse(text);
    } catch {}
    if (signature !== null && typeof json?.taskId === "string") {
      timed.push({
        deliveryId: headers["x-github-delivery"] as string,
        event,
        status: response.status,
        outcome: json.outcome,
        taskId: json.taskId,
        durationMs,
      });
    }
    return { status: response.status, json };
  };
  const sign = (body: string) =>
    `sha256=${createHmac("sha256", options.webhookSecret).update(body).digest("hex")}`;

  record("Docker reviewer is stopped during admission", !deps.reviewerRunning(), {
    hint: "Run `pnpm factory down` first: admission must not depend on the reviewer.",
  });

  // 1. The automatic task GitHub's own signed deliveries created for the PR's current head, and
  // the superseded tasks, automatic or manual, of its older heads.
  let found: ThreadSummaryView | undefined;
  let older: ThreadSummaryView[] = [];
  for (let waited = 0; ; waited += 5) {
    const produced = await tasksFor(options.repository, options.pr);
    const current = produced.filter(
      (task) =>
        task.message.labels?.trigger === "automatic" &&
        task.message.labels?.[SUPERSEDED_BY_LABEL] === undefined,
    );
    found = current.find(
      (task) =>
        task.message.text.includes('"kind": "github-webhook"') &&
        !task.message.text.includes('"deliveryId": "acceptance-'),
    );
    older = produced.filter((task) => task.message.labels?.head !== found?.message.labels?.head);
    const settled = found && current.length === 1 && (!options.expectSupersession || older.length);
    if (settled || waited >= options.waitSeconds) break;
    await sleep(5_000);
  }
  if (
    !record("GitHub's signed delivery admitted a review task", found !== undefined, {
      repository: options.repository,
      pr: options.pr,
      hint: found
        ? undefined
        : "Open the PR after installing the App, or redeliver its opened event.",
    }) ||
    !found
  ) {
    return finish();
  }
  const task = found.message;
  let request: ReviewRequest | undefined;
  try {
    request = parseReviewTaskText(task.text);
  } catch (error) {
    record("task carries a valid review request", false, { error: (error as Error).message });
    return finish();
  }
  record("task carries a valid review request", true, {
    taskId: task.id,
    requestId: request.requestId,
    deliveryId: request.source.kind === "github-webhook" ? request.source.deliveryId : null,
    head: request.pullRequest.head.sha,
  });
  record("task owner is the whitelisted bridge principal", task.task?.owner === options.producer, {
    owner: task.task?.owner,
    by: task.task?.by,
  });
  record("task text carries no webhook secret", !task.text.includes(options.webhookSecret));

  // Older heads' tasks: called off (or kept, when already completed) and marked superseded by
  // the current head, with their history intact.
  const head = request.pullRequest.head.sha;
  const stale = older.filter(
    (other) =>
      other.message.task?.owner !== options.producer ||
      other.message.labels?.[SUPERSEDED_BY_LABEL] !== head ||
      !["canceled", "completed"].includes(other.message.task?.state ?? ""),
  );
  if (options.expectSupersession || older.length > 0) {
    record(
      "every older head's task is superseded by the current head",
      older.length > 0 && stale.length === 0,
      {
        currentHead: head,
        older: older.map((other) => ({
          taskId: other.message.id,
          head: other.message.labels?.head,
          state: other.message.task?.state,
          supersededBy: other.message.labels?.[SUPERSEDED_BY_LABEL] ?? null,
        })),
        hint:
          older.length > 0
            ? undefined
            : "Push a commit to the PR after it was admitted, then rerun with --expect-supersession.",
      },
    );
  }

  const event = (pr: number, repository = request.repository, action = "opened") =>
    JSON.stringify({
      action,
      number: pr,
      repository: {
        id: repository.id,
        full_name: repository.fullName,
        html_url: repository.url,
      },
      installation: { id: request.source.installationId },
    });

  // 2. Unauthenticated input reaches the bridge (not Deployment Protection) and is rejected.
  const body = event(options.pr);
  const unsigned = await deliver(body, null);
  record(
    "unsigned delivery is rejected by the bridge itself",
    unsigned.status === 401 && unsigned.json?.outcome === "rejected",
    {
      status: unsigned.status,
      hint: unsigned.json
        ? undefined
        : "Not the bridge's answer: is Deployment Protection intercepting the route?",
    },
  );
  const tampered = await deliver(
    body.replace(`"number":${options.pr}`, `"number":${options.pr + 1}`),
    sign(body),
  );
  record("tampered delivery is rejected", tampered.status === 401, { status: tampered.status });

  // 3. A signed redelivery of the same opening converges on the same task.
  const replay = await deliver(body, sign(body));
  record(
    "signed redelivery admits the same task",
    replay.status === 202 && replay.json?.taskId === task.id,
    {
      status: replay.status,
      taskId: replay.json?.taskId,
    },
  );
  // A different event for the same head, and a stale opening, both converge on it too.
  const synchronize = event(options.pr, request.repository, "synchronize");
  const resync = await deliver(synchronize, sign(synchronize));
  record(
    "signed synchronize for the current head admits the same task",
    resync.status === 202 && resync.json?.taskId === task.id,
    { status: resync.status, taskId: resync.json?.taskId },
  );
  const afterReplays = await tasksFor(options.repository, options.pr);
  record(
    "redeliveries created no second task",
    afterReplays.filter(
      (t) => t.message.labels?.trigger === "automatic" && t.message.labels?.head === head,
    ).length === 1,
  );
  record(
    "redeliveries left the current task open and older ones closed",
    afterReplays.every((t) =>
      t.message.labels?.head === head
        ? t.message.labels?.[SUPERSEDED_BY_LABEL] === undefined
        : t.message.task?.state !== "ready" && t.message.task?.state !== "claimed",
    ),
  );

  /** Asks the bridge for repository access to a task; the answer's token stays in memory. */
  async function askForAccess(check: RepositoryAccessCheck, taskId: string, key: string) {
    const response = await doFetch(check.url, {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify({ taskId }),
    });
    const json = (await response.json().catch(() => ({}))) as {
      token?: string;
      reason?: string;
      repository?: { id?: number; fullName?: string };
      permissions?: Record<string, string>;
      expiresAt?: string;
    };
    return { status: response.status, json, cacheControl: response.headers.get("cache-control") };
  }

  /**
   * While the task is claimed: a wrong key is refused; the right one gets a token for exactly the
   * task's repository with read permissions only, which reads the pinned head commit, cannot
   * write (it tries to create an unreferenced blob, which changes nothing even if it worked) and
   * cannot see another repository.
   */
  async function repositoryAccessWhileClaimed(
    check: RepositoryAccessCheck,
    taskId: string,
    reviewed: ReviewRequest,
    run: BridgeAcceptanceOptions,
  ): Promise<void> {
    const wrong = await askForAccess(check, taskId, `${check.key.slice(0, -2)}xx`);
    record("repository access refuses a wrong reviewer access key", wrong.status === 401, {
      status: wrong.status,
    });
    const granted = await askForAccess(check, taskId, check.key);
    const token = granted.json.token ?? "";
    const permissions = granted.json.permissions ?? {};
    const api = (check.githubApiUrl ?? "https://api.github.com").replace(/\/+$/, "");
    const github = (path: string, init: RequestInit = {}) =>
      doFetch(`${api}${path}`, {
        ...init,
        headers: {
          accept: "application/vnd.github+json",
          authorization: `Bearer ${token}`,
          "user-agent": "access-guild-bridge-verify",
          ...(init.body ? { "content-type": "application/json" } : {}),
        },
      }).then((response) => response.status);
    const head = token
      ? await github(`/repos/${run.repository}/commits/${reviewed.pullRequest.head.sha}`)
      : 0;
    const write = token
      ? await github(`/repos/${run.repository}/git/blobs`, {
          method: "POST",
          body: JSON.stringify({ content: "bridge-verify write probe", encoding: "utf-8" }),
        })
      : 0;
    const other =
      token && run.disallowedRepository ? await github(`/repos/${run.disallowedRepository}`) : null;
    record(
      "repository access for the claimed task is a read-only token scoped to its repository",
      granted.status === 200 &&
        granted.cacheControl === "no-store" &&
        granted.json.repository?.id === reviewed.repository.id &&
        permissions.contents === "read" &&
        Object.values(permissions).every((level) => level === "read") &&
        head === 200 &&
        (write === 403 || write === 404) &&
        (other === null || other === 404),
      {
        status: granted.status,
        cacheControl: granted.cacheControl,
        repository: granted.json.repository ?? null,
        permissions,
        expiresAt: granted.json.expiresAt ?? null,
        headCommitRead: head,
        writeAttempt: write,
        otherRepositoryRead: other,
      },
    );
  }

  // 4. The task is claimable, then handed back: by the reviewer through the Board gateway when
  // repository access is checked (the bridge grants access to the reviewer's real claim), or
  // else by your login.
  if (options.repositoryAccess) {
    const check = options.repositoryAccess;
    let claim: GatewayClaim | undefined;
    try {
      claim = await reviewerGateway(check.gatewayUrl, check.key, doFetch).claim(task.id);
    } catch (error) {
      record("the reviewer claims the admitted task through the Board gateway", false, {
        status: error instanceof BoardError ? error.status : null,
        error: error instanceof BoardError ? error.code : (error as Error).message,
      });
    }
    if (claim) {
      record(
        "the reviewer claims the admitted task through the Board gateway",
        claim.task.id === task.id && claim.task.task?.claim?.actor.endsWith("+reviewer") === true,
        {
          claimed: claim.task.id,
          actor: claim.task.task?.claim?.actor ?? null,
          epoch: claim.epoch,
        },
      );
      await repositoryAccessWhileClaimed(check, task.id, request, options);
      await claim.release();
      const after = await askForAccess(check, task.id, check.key);
      record("repository access is refused once the claim is released", after.status === 409, {
        status: after.status,
        reason: after.json.reason ?? null,
      });
    }
  } else {
    const claimer = deps.board.as("acceptance");
    try {
      const claim = await claimer.tasks.claim({
        channel: options.channel,
        from: [options.producer],
        label: {
          repository: options.repository,
          pr: String(options.pr),
          head: request.pullRequest.head.sha,
          trigger: "automatic",
        },
      });
      record("task is claimable from the trusted producer", claim?.task.id === task.id, {
        claimed: claim?.task.id ?? null,
      });
      await claim?.release();
    } catch (error) {
      record("task is claimable from the trusted producer", false, {
        error: (error as Error).message,
      });
    }
  }

  if (options.draftPr !== undefined) {
    const draft = await deliver(event(options.draftPr), sign(event(options.draftPr)));
    record(
      "draft PR is deferred without a task",
      draft.status === 200 && (await tasksFor(options.repository, options.draftPr)).length === 0,
      {
        status: draft.status,
        reason: draft.json?.reason,
      },
    );
  }
  if (options.forkPr !== undefined) {
    const fork = await deliver(event(options.forkPr), sign(event(options.forkPr)));
    const forkTask = (await tasksFor(options.repository, options.forkPr))[0];
    record(
      "fork PR is admitted through the base repository",
      fork.status === 202 &&
        forkTask !== undefined &&
        parseReviewTaskText(forkTask.message.text).pullRequest.fromFork,
      {
        status: fork.status,
        reason: fork.json?.reason,
      },
    );
  }
  if (options.disallowedRepository !== undefined) {
    const other = event(options.pr, {
      id: request.repository.id + 1,
      fullName: options.disallowedRepository,
      url: `https://github.com/${options.disallowedRepository}`,
    });
    const refused = await deliver(other, sign(other));
    record("repository outside the policy is rejected", refused.status === 403, {
      status: refused.status,
    });
  }
  if (options.manual) await manualChecks(request);
  if (options.recovery) await recoveryChecks(options.recovery);

  // GitHub's own deliveries are timed only in its delivery log; the operator's signed ones
  // travel the same admission path and are timed here.
  const slowestMs = Math.max(0, ...timed.map((delivery) => delivery.durationMs));
  record(
    "every signed delivery that admitted or found a task answered within GitHub's 10 s deadline",
    timed.length > 0 && slowestMs < GITHUB_DELIVERY_DEADLINE_MS,
    {
      deadlineMs: GITHUB_DELIVERY_DEADLINE_MS,
      slowestMs,
      deliveries: timed,
      hint:
        timed.length === 0
          ? "No signed delivery admitted or found a task, so no answer was timed."
          : undefined,
    },
  );
  return finish();

  /**
   * Missed-intake recovery: the schedule is registered and protected, a scheduled run recovered
   * the PR whose delivery was missed, and an operator run converges on existing work.
   */
  async function recoveryChecks(recovery: RecoveryOptions): Promise<void> {
    const crons = (await deps.deployedCrons?.()) ?? null;
    record(
      "reconciliation is scheduled every five minutes on the production deployment",
      crons?.some(
        (cron) => cron.path === RECONCILE_CRON.path && cron.schedule === RECONCILE_CRON.schedule,
      ) === true,
      {
        crons,
        hint:
          crons === null
            ? "Could not read the project's cron jobs: run from a linked checkout with the Vercel CLI logged in."
            : undefined,
      },
    );

    const invoke = async (authorization: string | null) => {
      const headers: Record<string, string> = {};
      if (authorization !== null) headers.authorization = authorization;
      const response = await doFetch(recovery.url, { method: "POST", headers });
      let json: Record<string, unknown> | null = null;
      try {
        json = (await response.json()) as Record<string, unknown>;
      } catch {}
      return { status: response.status, json };
    };
    for (const [name, authorization] of [
      ["without a secret", null],
      ["with a wrong secret", `Bearer acceptance-wrong-${randomUUID()}`],
    ] as const) {
      const refused = await invoke(authorization);
      record(
        `reconciliation ${name} is refused by the bridge itself`,
        refused.status === 401 && refused.json?.outcome === "rejected",
        {
          status: refused.status,
          hint: refused.json
            ? undefined
            : "Not the bridge's answer: is Deployment Protection intercepting the route?",
        },
      );
    }

    // A scheduled run, not the operator, admits the PR whose opening was never delivered.
    const sourceOf = (summary: ThreadSummaryView) => {
      try {
        return parseReviewTaskText(summary.message.text).source;
      } catch {
        return undefined;
      }
    };
    let missed: ThreadSummaryView[] = [];
    let recovered: ThreadSummaryView | undefined;
    for (let waited = 0; ; waited += 15) {
      missed = await tasksFor(options.repository, recovery.missedPr);
      recovered = missed.find((task) => {
        const source = sourceOf(task);
        return source?.kind === "github-reconciliation" && source.run === "scheduled";
      });
      if (recovered || waited >= recovery.scheduleWaitSeconds) break;
      await sleep(15_000);
    }
    const delivered = missed.filter((task) => sourceOf(task)?.kind === "github-webhook");
    record("no webhook delivery admitted the missed PR", delivered.length === 0, {
      pr: recovery.missedPr,
      hint:
        delivered.length === 0
          ? undefined
          : "Open the PR while the App's webhook is inactive, then reactivate it.",
    });
    const recoveredSource = recovered ? sourceOf(recovered) : undefined;
    record("the five-minute schedule recovered the missed PR", recovered !== undefined, {
      pr: recovery.missedPr,
      taskId: recovered?.message.id ?? null,
      owner: recovered?.message.task?.owner,
      source: recoveredSource,
      hint: recovered
        ? undefined
        : "No scheduled run admitted it: is the team on Pro or Enterprise, is CRON_SECRET set on the current production deployment, and does the Cron Jobs tab list the job?",
    });
    if (recovered) {
      record(
        "recovered task's owner is the whitelisted bridge principal",
        recovered.message.task?.owner === options.producer,
        { owner: recovered.message.task?.owner },
      );
    }

    // On demand, as when enabling or recovering the bridge: work already on Board is current.
    const runs = await reconcileOnDemand(recovery.url, recovery.cronSecret, doFetch);
    const reported = runs.flatMap((run) => run.pullRequests);
    record(
      "operator-invoked reconciliation completes",
      runs.every((run) => run.status === 200 && run.outcome === "reconciled"),
      {
        runs: runs.map((run) => ({
          status: run.status,
          outcome: run.outcome,
          scan: run.scan,
          failed: [...run.repositories, ...run.pullRequests].filter(
            (entry) => entry.outcome !== "listed" && entry.outcome !== "current",
          ),
        })),
      },
    );
    const of = (pr: number) =>
      reported.find((entry) => entry.repository === options.repository && entry.pr === pr);
    const missedOutcome = of(recovery.missedPr);
    record(
      "operator run finds the missed PR's recovered task without a second one",
      recovered !== undefined &&
        missedOutcome?.outcome === "current" &&
        missedOutcome.taskId === recovered.message.id,
      { outcome: missedOutcome?.outcome ?? null, taskId: missedOutcome?.taskId },
    );
    const deliveredOutcome = of(options.pr);
    record(
      "operator run finds GitHub's delivered task without a second one",
      deliveredOutcome?.outcome === "current" && deliveredOutcome.taskId === task.id,
      { outcome: deliveredOutcome?.outcome ?? null, taskId: deliveredOutcome?.taskId },
    );
    const automaticPerHead = async (pr: number) => {
      const counts = new Map<string, number>();
      for (const summary of await tasksFor(options.repository, pr)) {
        if (summary.message.labels?.trigger !== "automatic") continue;
        const headOf = summary.message.labels?.head ?? "";
        counts.set(headOf, (counts.get(headOf) ?? 0) + 1);
      }
      return [...counts.values()];
    };
    const counts = [
      ...(await automaticPerHead(options.pr)),
      ...(await automaticPerHead(recovery.missedPr)),
    ];
    record(
      "reconciliation left one automatic task per head",
      counts.length > 0 && counts.every((count) => count === 1),
      { counts },
    );
  }

  /**
   * Manual re-review: GitHub's own command delivery for the current head, replays of it and of
   * any command for an older head, and commands that must not admit.
   */
  async function manualChecks(automatic: ReviewRequest): Promise<void> {
    const manualTasks = async () =>
      (await tasksFor(options.repository, options.pr)).filter(
        (task) => task.message.labels?.trigger === "manual",
      );
    const fromGitHub = (await manualTasks()).filter(
      (task) => !task.message.text.includes('"deliveryId": "acceptance-'),
    );
    const own = fromGitHub.find(
      (task) => task.message.labels?.head === automatic.pullRequest.head.sha,
    );
    let manual: ReviewRequest | undefined;
    try {
      manual = own ? parseReviewTaskText(own.message.text) : undefined;
    } catch {}
    const trigger = manual?.trigger.kind === "manual" ? manual.trigger : undefined;
    if (
      !record(
        "GitHub's signed `@reviewer review` delivery admitted a manual review task",
        own !== undefined && trigger !== undefined && own.message.task?.owner === options.producer,
        {
          taskId: own?.message.id ?? null,
          requestId: manual?.requestId,
          requestedBy: trigger?.requestedBy.login,
          authorization: trigger?.authorization,
          hint: own
            ? undefined
            : "After the PR's latest push, comment `@reviewer review` on it from an account with write access.",
        },
      ) ||
      !own ||
      !trigger
    ) {
      return;
    }
    record(
      "manual review is a fresh request next to the automatic one",
      manual?.requestId !== automatic.requestId && own.message.id !== task.id,
    );

    const comment = (commentId: number, body: string, author: { login: string; id: number }) =>
      JSON.stringify({
        action: "created",
        issue: { number: options.pr, pull_request: { url: automatic.pullRequest.url } },
        comment: {
          id: commentId,
          html_url: `${automatic.pullRequest.url}#issuecomment-${commentId}`,
          body,
          user: author,
          performed_via_github_app: null,
        },
        repository: {
          id: automatic.repository.id,
          full_name: automatic.repository.fullName,
          html_url: automatic.repository.url,
        },
        installation: { id: automatic.source.installationId },
      });
    const send = (body: string) => deliver(body, sign(body), randomUUID(), "issue_comment");

    const replay = await send(comment(trigger.commentId, "@reviewer review", trigger.requestedBy));
    record(
      "signed replay of the command admits the same task",
      replay.status === 202 && replay.json?.taskId === own.message.id,
      { status: replay.status, taskId: replay.json?.taskId },
    );
    // A command made before the latest push names a review of a head that is gone: replaying it
    // finds that task as it is, superseded, and never reopens it.
    const earlier = fromGitHub.find((task) => task.message.labels?.head !== head);
    let earlierTrigger: ReviewRequest["trigger"] | undefined;
    try {
      earlierTrigger = earlier ? parseReviewTaskText(earlier.message.text).trigger : undefined;
    } catch {}
    if (earlier && earlierTrigger?.kind === "manual") {
      const again = await send(
        comment(earlierTrigger.commentId, "@reviewer review", earlierTrigger.requestedBy),
      );
      const after = (await manualTasks()).find((task) => task.message.id === earlier.message.id);
      record(
        "replayed command for an older head finds its superseded task without reopening it",
        again.status < 300 &&
          again.json?.taskId === earlier.message.id &&
          after?.message.task?.state === earlier.message.task?.state &&
          after?.message.labels?.[SUPERSEDED_BY_LABEL] !== undefined,
        {
          status: again.status,
          outcome: again.json?.outcome,
          taskId: again.json?.taskId,
          state: after?.message.task?.state,
        },
      );
    }
    const before = (await manualTasks()).length;
    // Synthetic comment ids far above real ones, so they never name an existing comment.
    const unrelated = await send(
      comment(9_000_000_000 + (Date.now() % 1_000_000), "Thanks, looks good.", trigger.requestedBy),
    );
    record("unrelated comment is ignored", unrelated.status === 200, {
      status: unrelated.status,
      reason: unrelated.json?.reason,
    });
    if (options.readOnlyCaller !== undefined) {
      const denied = await send(
        comment(9_100_000_000 + (Date.now() % 1_000_000), "@reviewer review", {
          login: options.readOnlyCaller,
          id: 1,
        }),
      );
      record("read-only caller's command is refused", denied.status === 403, {
        status: denied.status,
        reason: denied.json?.reason,
      });
    }
    record(
      "refused and unrelated comments created no task",
      (await manualTasks()).length === before,
    );
  }

  async function finish(): Promise<boolean> {
    const passed = checks.length > 0 && checks.every((check) => check.status === "PASS");
    if (options.evidenceDir) {
      const report = `${JSON.stringify({ at: new Date().toISOString(), url: options.url, checks }, null, 2)}\n`;
      if (
        report.includes(options.webhookSecret) ||
        (options.recovery && report.includes(options.recovery.cronSecret))
      ) {
        console.log("FAIL  evidence would contain a secret; not written");
        return false;
      }
      mkdirSync(options.evidenceDir, { recursive: true });
      writeFileSync(join(options.evidenceDir, "bridge-acceptance.json"), report);
      console.log(`Evidence written to ${options.evidenceDir}`);
    }
    console.log(passed ? "Overall: PASS" : "Overall: FAIL");
    return passed;
  }
}
