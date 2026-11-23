import { createHmac, randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseReviewTaskText, type ReviewRequest } from "@access-guild/contracts";
import { SUPERSEDED_BY_LABEL } from "@access-guild/contracts/review-task";
import type { Board, ThreadSummaryView } from "@vercel/board";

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
  evidenceDir?: string;
}

export interface BridgeAcceptanceDependencies {
  /** The operator's handle on the team Board (their Vercel login), never the bridge's. */
  board: Board;
  /** Whether the Docker reviewer is running; admission must not depend on it. */
  reviewerRunning: () => boolean;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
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
    const response = await doFetch(options.url, { method: "POST", headers, body });
    const text = await response.text();
    let json: Record<string, unknown> | null = null;
    try {
      json = JSON.parse(text);
    } catch {}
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
    found = current.find((task) => !task.message.text.includes('"deliveryId": "acceptance-'));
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
    deliveryId: request.source.deliveryId,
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

  // 4. The task is claimable from the trusted producer, then handed back.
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
  return finish();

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
      if (report.includes(options.webhookSecret)) {
        console.log("FAIL  evidence would contain the webhook secret; not written");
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
