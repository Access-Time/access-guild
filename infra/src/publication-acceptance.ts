import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseReviewTaskText } from "@access-guild/contracts";
import {
  formatReviewResult,
  parseReviewReport,
  parseReviewResult,
  REVIEW_RESULT_SCHEMA,
  type ReviewReport,
} from "@access-guild/contracts/review-report";
import { SUPERSEDED_BY_LABEL } from "@access-guild/contracts/review-task";
import {
  PUBLICATION_LABEL,
  type PublicationRecord,
  publicationRecords,
} from "@access-guild/github/publication-record";
import { PUBLICATION_RECOVERY_CRON } from "@access-guild/github/publication-recovery-schedule";
import type { Board, MessageView } from "@vercel/board";

/** The publisher's watcher id and Board profile in the deployed bridge. */
const PUBLISHER_PROFILE = "github-publisher";
const PRODUCER_PROFILE = "github-bridge";

/**
 * Hosted acceptance of GitHub review publication, run by the operator against the deployed
 * bridge, the team's Board and a controlled repository, with the Docker reviewer running. It
 * writes to the hosted Board only to make one forged completion (as the operator, never the
 * bridge), and never prints a credential.
 */
export interface PublicationAcceptanceOptions {
  /** The bridge's production origin, e.g. https://<project>.vercel.app */
  url: string;
  /** Enabled repository and an open PR whose current head the bridge admitted. */
  repository: string;
  pr: number;
  channel: string;
  /** Exact Board principal of the bridge deployment, e.g. vercel:project:prj_…:production. */
  producer: string;
  /** The bridge's `BOARD_REVIEWER_ACTOR`, the reviewer actor allowed to complete tasks. */
  reviewerActor: string;
  /** Seconds to wait for the reviewer's completion and then the publication. */
  waitSeconds: number;
  /** Seconds a forged completion or wake-up is watched for an unauthorized publication. */
  deniedWaitSeconds: number;
  githubApiUrl?: string;
  /** Operator's read-only GitHub token for a private repository; never printed. */
  githubToken?: string;
  evidenceDir?: string;
  /**
   * Makes the forged completion and forged wake-up (default true). A composed run that checks
   * several PRs forges once, not once per PR.
   */
  forgery?: boolean;
  /**
   * Proves scheduled publication recovery instead of the watcher: the operator paused the
   * watcher (`BOARD_PUBLICATION_WATCHER=paused`, redeployed), so the completion's wake-up is
   * missed and only a scheduled recovery run may publish it.
   */
  recovery?: {
    /** Operator-held copy of the bridge project's `CRON_SECRET`; never printed. */
    cronSecret: string;
    /** Seconds to wait for a scheduled run to publish the completion. */
    scheduleWaitSeconds: number;
  };
}

export interface PublicationAcceptanceDependencies {
  /** The operator's handle on the team Board (their Vercel login), never the bridge's. */
  board: Board;
  /**
   * Watcher ids registered for the bridge deployment, or null when they could not be read.
   * Defaults to Board's listing of registrations, which needs `manage` in the channel.
   */
  registeredWatchers?: () => Promise<string[] | null>;
  /** The bridge project's cron jobs as Vercel lists them, or null when they could not be read. */
  deployedCrons?: () => Promise<{ path: string; schedule: string }[] | null>;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

interface Check {
  name: string;
  status: "PASS" | "FAIL";
  detail?: unknown;
}

interface GitHubReview {
  id: number;
  state: string;
  commit_id: string;
  body: string;
  user?: { login: string; type: string };
}

export async function publicationAcceptance(
  options: PublicationAcceptanceOptions,
  deps: PublicationAcceptanceDependencies,
): Promise<boolean> {
  const checks: Check[] = [];
  const doFetch = deps.fetch ?? fetch;
  const sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const api = (options.githubApiUrl ?? "https://api.github.com").replace(/\/+$/, "");
  const producerActor = `${options.producer}+${PRODUCER_PROFILE}`;
  const publisherActor = `${options.producer}+${PUBLISHER_PROFILE}`;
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
  const github = async <T>(path: string): Promise<T | null> => {
    const response = await doFetch(`${api}${path}`, {
      headers: {
        accept: "application/vnd.github+json",
        "user-agent": "access-guild-acceptance",
        ...(options.githubToken ? { authorization: `Bearer ${options.githubToken}` } : {}),
      },
    });
    return response.ok ? ((await response.json()) as T) : null;
  };
  const reviewsOnPr = async () =>
    (await github<GitHubReview[]>(
      `/repos/${options.repository}/pulls/${options.pr}/reviews?per_page=100`,
    )) ?? [];
  const thread = async (taskId: string): Promise<MessageView[]> => {
    const replies: MessageView[] = [];
    for (let after = taskId; replies.length < 3000; ) {
      const page = await deps.board.thread(taskId, { limit: 100, after });
      replies.push(...page.replies);
      const last = page.replies.at(-1)?.id;
      if (page.replies.length < 100 || !last) break;
      after = last;
    }
    return replies;
  };
  const publications = async (taskId: string) =>
    publicationRecords(await thread(taskId), publisherActor);

  // 1. The watcher is registered for the deployment, through its own Board route.
  const registration = await doFetch(new URL("/api/board/watchers", options.url), {
    method: "POST",
  }).catch(() => null);
  record("bridge's Board route answered the watcher registration", registration !== null, {
    status: registration?.status,
  });
  const registered = await (
    deps.registeredWatchers ??
    (async () => {
      try {
        const all = await deps.board.watchers();
        return all
          .filter((entry) => entry.owner === options.producer)
          .flatMap((entry) => Object.keys(entry.watch));
      } catch {
        return null;
      }
    })
  )();
  const listing =
    registered === null
      ? { hint: "Board did not list registrations; your account needs manage in the channel." }
      : { watchers: registered };
  const { recovery } = options;
  const recoveryUrl = new URL(PUBLICATION_RECOVERY_CRON.path, options.url);
  if (!recovery) {
    record(
      "publication watcher is registered for the bridge deployment",
      registered?.includes(PUBLISHER_PROFILE) === true,
      listing,
    );
  } else {
    record(
      "publication watcher is paused: no wake-up reaches the bridge, only the schedule",
      registered !== null && !registered.includes(PUBLISHER_PROFILE),
      { ...listing, hint: "Set BOARD_PUBLICATION_WATCHER=paused on the bridge and redeploy." },
    );
    const crons = (await deps.deployedCrons?.()) ?? null;
    record(
      "deployment registered the publication recovery cron",
      crons?.some(
        (cron) =>
          cron.path === PUBLICATION_RECOVERY_CRON.path &&
          cron.schedule === PUBLICATION_RECOVERY_CRON.schedule,
      ) === true,
      crons === null ? { hint: "`vercel crons list --json` failed in apps/github." } : { crons },
    );
    const refusals = await Promise.all(
      [undefined, "Bearer wrong-secret-for-acceptance-0123456789"].map(async (authorization) => {
        const answer = await doFetch(recoveryUrl, {
          method: "POST",
          headers: authorization ? { authorization } : {},
        }).catch(() => null);
        return answer?.status;
      }),
    );
    record(
      "publication recovery refuses runs without the deployment's CRON_SECRET",
      refusals.every((status) => status === 401),
      { statuses: refusals },
    );
  }

  // 2. The reviewer completed the admitted task for the PR's current head.
  let task: MessageView | undefined;
  for (let waited = 0; ; waited += 5) {
    const { tasks } = await deps.board.tasks.list({
      channel: options.channel,
      state: "all",
      label: { kind: "review", repository: options.repository, pr: String(options.pr) },
    });
    task = tasks
      .map((entry) => entry.message)
      .filter(
        (message) =>
          message.task?.by === producerActor && message.labels?.[SUPERSEDED_BY_LABEL] === undefined,
      )
      .at(-1);
    if (task?.task?.state === "completed" || waited >= options.waitSeconds) break;
    await sleep(5_000);
  }
  if (
    !record(
      "reviewer completed the bridge's review task for the current head",
      task?.task?.state === "completed",
      {
        taskId: task?.id,
        state: task?.task?.state,
      },
    )
  ) {
    return finish();
  }
  const taskId = task?.id as string;
  const result = parseReviewResult(task?.task?.result ?? "");

  // 3. The publisher recorded a published publication record, separate from the completed task: in a
  // recovery run, made by a scheduled recovery run, as only the scheduler could deliver it.
  let published: PublicationRecord | undefined;
  let all: PublicationRecord[] = [];
  const wait = recovery ? recovery.scheduleWaitSeconds : options.waitSeconds;
  for (let waited = 0; ; waited += 5) {
    all = await publications(taskId);
    published = all.find((entry) => entry.status === "published");
    const settled = all.some((entry) => entry.status === "withheld" || entry.status === "failed");
    if (published || settled || waited >= wait) break;
    await sleep(5_000);
  }
  if (
    !record("publisher recorded a published publication record on Board", published !== undefined, {
      statuses: all.map((entry) => ({
        status: entry.status,
        cause: entry.cause,
        reason: entry.reason,
        delivery: entry.delivery,
      })),
    })
  ) {
    return finish();
  }
  if (recovery) {
    record(
      "a scheduled publication recovery run delivered the missed completion",
      published?.delivery?.by === "scheduled",
      { delivery: published?.delivery },
    );
  }
  const { message: root } = await deps.board.thread(taskId, { limit: 1 });
  record(
    "task stays completed with its result; publication status is its own label",
    root.task?.state === "completed" &&
      root.task.result === task?.task?.result &&
      root.labels[PUBLICATION_LABEL] === "published",
    { state: root.task?.state, publication: root.labels[PUBLICATION_LABEL] },
  );
  const request = parseReviewTaskText(root.text);
  record(
    "publication record names the accepted attempt, report and reviewed head",
    published?.attemptId === result.attemptId &&
      published?.reportSha256 === result.report.sha256 &&
      published?.reviewedHead === request.pullRequest.head.sha,
    { attemptId: published?.attemptId, reviewedHead: published?.reviewedHead },
  );

  // 4. GitHub shows exactly that review, on the reviewed commit, with its marker: an approval
  // for a PASS, a comment otherwise.
  const reviewId = published?.review?.id ?? 0;
  const review = await github<GitHubReview>(
    `/repos/${options.repository}/pulls/${options.pr}/reviews/${reviewId}`,
  );
  const expectedState = result.verdict === "PASS" ? "APPROVED" : "COMMENTED";
  record(
    `GitHub has the recorded review as ${expectedState} (verdict ${result.verdict}) on the reviewed commit`,
    review?.state === expectedState && review.commit_id === published?.reviewedHead,
    { id: reviewId, state: review?.state, commit: review?.commit_id, url: published?.review?.url },
  );
  // The App's reactions on the PR: the verdict's, and no 👀 left from the claim.
  const want = { PASS: "+1", FAIL: "-1", INCOMPLETE: "confused" }[result.verdict];
  const reactions =
    (await github<{ content: string; user?: { login: string } }[]>(
      `/repos/${options.repository}/issues/${options.pr}/reactions?per_page=100`,
    )) ?? [];
  const own = reactions
    .filter((reaction) => reaction.user?.login === review?.user?.login)
    .map((reaction) => reaction.content);
  record(
    "the App's PR reaction is the verdict's, with no 👀 left from the claim",
    own.includes(want) && !own.includes("eyes"),
    { want, own },
  );
  const reviews = await reviewsOnPr();
  const marked = reviews.filter(
    (entry) => published?.marker && entry.body.includes(published.marker),
  );
  record("exactly one review on the PR carries the publication's marker", marked.length === 1, {
    marked: marked.map((entry) => entry.id),
  });
  if (recovery) {
    // Deployment recovery, as the operator runs it after a deploy: the task is already settled.
    const answer = await doFetch(new URL(`?task=${encodeURIComponent(taskId)}`, recoveryUrl), {
      method: "POST",
      headers: { authorization: `Bearer ${recovery.cronSecret}` },
    }).catch(() => null);
    const body = (await answer?.json().catch(() => null)) as {
      run?: string;
      tasks?: { taskId: string; outcome: string }[];
    } | null;
    const again = (await reviewsOnPr()).filter(
      (entry) => published?.marker && entry.body.includes(published.marker),
    );
    const { message: after } = await deps.board.thread(taskId, { limit: 1 });
    record(
      "an operator recovery run finds the task already published, posting nothing more",
      answer?.status === 200 &&
        body?.run === "operator" &&
        body.tasks?.[0]?.outcome === "already-published" &&
        again.length === 1 &&
        after.task?.state === "completed" &&
        after.task.epoch === root.task?.epoch,
      { status: answer?.status, tasks: body?.tasks, marked: again.length },
    );
  }
  const replies = await thread(taskId);
  const reportReply = replies.find((reply) => reply.id === result.report.message);
  let report: ReviewReport | null = null;
  try {
    const download = await deps.board.download(result.report.attachment);
    report = parseReviewReport(JSON.parse(await download.text()));
  } catch {}
  record(
    "accepted report is the reviewer's own reply, readable from Board alone",
    report !== null && reportReply?.by.actor === options.reviewerActor,
    { by: reportReply?.by.actor },
  );
  if (report && review) {
    const body = review.body;
    const headline = {
      PASS: "## ✅ Approved",
      FAIL: "## ❌ Failed",
      INCOMPLETE: "## ⚠️ Incomplete",
    }[report.verdict];
    record(
      "review states verdict, confidence, summary and spec coverage honestly",
      body.includes(headline) &&
        body.includes(`### Confidence ${report.confidence.score}/5`) &&
        (!report.summary || body.includes("<sub>")) &&
        (report.coverage.spec !== "unavailable" ||
          body.includes("_No linked spec: general review._")),
      { headline },
    );
    // The explainer's walkthrough is its own App comment on the PR, kept one per PR.
    if (report.walkthrough) {
      const marker = `access-guild:pr-walkthrough repository=${options.repository} pr=${options.pr}`;
      const comments =
        (await github<{ body?: string; user?: { login: string } }[]>(
          `/repos/${options.repository}/issues/${options.pr}/comments?per_page=100`,
        )) ?? [];
      const own = comments.filter(
        (comment) =>
          comment.user?.login === review.user?.login && (comment.body ?? "").includes(marker),
      );
      record(
        "the PR has exactly one walkthrough comment by the App, for the reviewed head",
        own.length === 1 &&
          (own[0]?.body ?? "").includes(report.binding.pullRequest.headSha.slice(0, 7)),
        { walkthroughComments: own.length },
      );
    }
    const comments =
      (await github<{ path: string; line: number | null }[]>(
        `/repos/${options.repository}/pulls/${options.pr}/reviews/${reviewId}/comments?per_page=100`,
      )) ?? [];
    const located = new Set(
      report.findings.flatMap((finding) =>
        finding.location?.line === undefined
          ? []
          : [`${finding.location.path}:${finding.location.endLine ?? finding.location.line}`],
      ),
    );
    record(
      "every inline comment sits on a location the report gave; the rest stay in the summary",
      comments.every((comment) => located.has(`${comment.path}:${comment.line}`)) &&
        report.findings.every((finding) => body.includes(finding.title.slice(0, 100))),
      { inline: comments.length, findings: report.findings.length },
    );
    record(
      "no credential appears in the review or the publication record",
      !/gh[sopu]_[A-Za-z0-9]{20,}|-----BEGIN/.test(`${body}${JSON.stringify(published)}`),
    );

    // 5. A completion by anyone but the reviewer, on a task not the bridge's, publishes nothing.
    if (options.forgery === false) return finish();
    const before = reviews.length;
    const forged = await deps.board.tasks.create(options.channel, {
      text: root.text,
      labels: {
        kind: "review",
        repository: options.repository,
        pr: String(options.pr),
        head: request.pullRequest.head.sha,
        trigger: "acceptance-forged",
      },
      noSync: true,
    });
    const claim = await deps.board.tasks.claim(forged.task.id, { lease: 60 });
    const bytes = new TextEncoder().encode(
      JSON.stringify({ ...report, binding: { ...report.binding, taskId: forged.task.id } }),
    );
    const file = await deps.board.upload({ data: bytes, name: "review-report.json" });
    const stored = await deps.board.reply(forged.task.id, {
      text: "forged report",
      attachments: [file],
      noSync: true,
    });
    await claim.complete(
      formatReviewResult({
        schema: REVIEW_RESULT_SCHEMA,
        attemptId: report.binding.attemptId,
        verdict: report.verdict,
        report: {
          message: stored.id,
          attachment: file.id,
          sha256: createHash("sha256").update(bytes).digest("hex"),
        },
      }),
    );
    // A wake-up anyone can send carries nothing the bridge trusts.
    const wake = await doFetch(new URL("/api/board/wake", options.url), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ forged: randomUUID(), taskId: forged.task.id }),
    }).catch(() => null);
    await sleep(options.deniedWaitSeconds * 1000);
    const afterForgery = await reviewsOnPr();
    const forgedRecords = await publications(forged.task.id);
    record(
      "a forged completion and a forged wake-up publish nothing and record nothing",
      afterForgery.length === before && forgedRecords.length === 0,
      {
        forgedTask: forged.task.id,
        wakeStatus: wake?.status,
        reviewsBefore: before,
        reviewsAfter: afterForgery.length,
      },
    );
  }
  return finish();

  function finish(): boolean {
    const passed = checks.length > 0 && checks.every((check) => check.status === "PASS");
    if (options.evidenceDir) {
      const report = `${JSON.stringify({ at: new Date().toISOString(), url: options.url, repository: options.repository, pr: options.pr, checks }, null, 2)}\n`;
      const secrets = [options.githubToken, options.recovery?.cronSecret].filter(Boolean);
      if (secrets.some((secret) => report.includes(secret as string))) {
        console.log("FAIL  evidence would contain a secret; not written");
        return false;
      }
      mkdirSync(options.evidenceDir, { recursive: true });
      writeFileSync(join(options.evidenceDir, "publication-acceptance.json"), report);
      console.log(`Evidence written to ${options.evidenceDir}`);
    }
    console.log(passed ? "Overall: PASS" : "Overall: FAIL");
    return passed;
  }
}
