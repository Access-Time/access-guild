import type { ReviewFinding, ReviewReport } from "@access-guild/contracts/review-report";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { storedTask } from "../../testing/board.ts";
import { type GitHubDouble, gitHubDouble } from "../../testing/github-double.ts";
import { connectGitHubDouble, disconnectGitHubDouble } from "../../testing/github-environment.ts";
import { type HubTest, hubTest } from "../../testing/hub.ts";
import {
  addReviewedPullRequest,
  captureLogs,
  completedTask,
  NEW_HEAD,
  PR,
  REPOSITORY,
  runDue,
} from "../../testing/publications.ts";
import { failingReviewReport, type ReportBound } from "../../testing/reports.ts";

const NOW = Date.UTC(2026, 11, 6, 12);

let github: GitHubDouble;
let t: HubTest;

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
  captureLogs();
  github = gitHubDouble();
  connectGitHubDouble(github);
  addReviewedPullRequest(github);
  t = hubTest();
});

afterEach(() => {
  disconnectGitHubDouble();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

type Change = (report: ReviewReport) => ReviewReport;

async function publishedReview(change: Change = (report) => report) {
  const completed = await completedTask(t, "review", {
    report: (bound: ReportBound) => change(failingReviewReport(bound)),
  });
  await runDue(t);
  const [review] = github.reviews(REPOSITORY, PR);
  return {
    ...completed,
    body: review?.body ?? "",
    comments: review?.comments ?? [],
    task: await storedTask(t, completed.taskId),
  };
}

const note = (finding: Partial<ReviewFinding> & { title: string }): ReviewFinding => ({
  axis: "standards",
  severity: "note",
  detail: `${finding.title}.`,
  ...finding,
});

describe("the review body", () => {
  it("keeps findings without a valid changed-line placement in the summary with the reason", async () => {
    const { body, comments, task } = await publishedReview((report) => ({
      ...report,
      inspection: {
        files: ["src/payments.py", "assets/logo.png", "src/other.py", "AGENTS.md"],
        gaps: [],
      },
      findings: [
        ...report.findings,
        note({
          title: "Range inside one hunk",
          location: { path: "src/payments.py", line: 42, endLine: 44 },
        }),
        note({
          title: "Range across two hunks",
          location: { path: "src/payments.py", line: 44, endLine: 94 },
        }),
        note({ title: "Binary asset changed", location: { path: "assets/logo.png", line: 1 } }),
        note({ title: "Unchanged caller", location: { path: "src/other.py", line: 7 } }),
        note({
          title: "Whole-file concern",
          detail: "The module mixes I/O and money rules.",
          location: { path: "src/payments.py" },
        }),
      ],
    }));

    expect(comments.map(({ path, line, start_line }) => ({ path, line, start_line }))).toEqual([
      { path: "src/payments.py", line: 42, start_line: undefined },
      { path: "src/payments.py", line: 44, start_line: 42 },
    ]);
    expect(body).toContain("line 12 of src/payments.py is not in the PR's diff");
    expect(body).toContain("lines 44-94 of src/payments.py are not one hunk of the PR's diff");
    expect(body).toContain("GitHub shows no diff for assets/logo.png");
    expect(body).toContain("src/other.py is not a changed file of the PR");
    expect(body).toContain("The module mixes I/O and money rules.");
    expect(task.publication?.delivered).toMatchObject({
      review: { inlineComments: 2, summaryOnlyFindings: 6 },
    });
  });

  it("keeps a finding in a file beyond the changed files GitHub lists in the summary", async () => {
    const listed = Array.from({ length: 3000 }, (_, n) => ({
      filename: `generated/file-${n}.ts`,
      patch: "@@ -1 +1 @@\n-old\n+new",
    }));
    github.updatePullRequest(REPOSITORY, PR, {
      files: [...listed, { filename: "src/payments.py", patch: "@@ -1 +1 @@\n-a\n+b" }],
    });

    const { body, comments } = await publishedReview();

    expect(body).not.toContain("is not a changed file of the PR");
    expect(body).toContain(
      "src/payments.py is not among the 3000 changed files GitHub lists for the PR",
    );
    expect(comments).toEqual([]);
  });

  it("shortens an oversized review by its findings, keeping the headline, confidence, spec line and limitations", async () => {
    const { body, marker, taskId, task } = await publishedReview((report) => ({
      ...report,
      findings: Array.from({ length: 200 }, (_, n) => ({
        axis: "standards" as const,
        severity: n === 0 ? ("blocking" as const) : ("note" as const),
        title: `Long finding ${n}`,
        detail: `Finding ${n}: ${"d".repeat(3900)}`,
        location: { path: "src/payments.py", line: 12 },
      })),
      limitations: ["Static inspection only: no project checks were run.", "Generated files."],
    }));

    expect(body.length).toBeLessThanOrEqual(60_000);
    expect(body).toContain(`<!-- ${marker} -->`);
    expect(body).toContain("## ❌ Failed: Long finding 0");
    expect(body).toContain("### Merge confidence 2/5: do not merge yet");
    expect(body).toContain("_No spec: general review._");
    expect(body).toContain("- Generated files.");
    expect(body).not.toContain("Long finding 199");
    expect(body).toContain(`full report is attached to Board task ${taskId}`);
    expect(task.publication?.delivered).toMatchObject({
      review: { inlineComments: 0, summaryOnlyFindings: 200 },
    });
  });

  it("shows an INCOMPLETE report as incomplete, never as a full PASS", async () => {
    const { body } = await publishedReview((report) => ({
      ...report,
      verdict: "INCOMPLETE",
      findings: [],
      inspection: {
        files: ["AGENTS.md"],
        gaps: [{ path: "src/payments.py", reason: "unreadable" }],
      },
    }));

    expect(body).toContain("## ⚠️ Incomplete: `src/payments.py` could not be fully read");
    expect(body).toContain("Not fully inspected: `src/payments.py` (unreadable)");
    expect(body).not.toContain("Approved");
  });

  it("lists Standards and Spec issues by axis, with the Spec result, the spec entry and each SPEC citation", async () => {
    const { body, comments } = await publishedReview((report) => ({
      ...report,
      coverage: { standards: "performed", spec: "performed" },
      assessments: {
        standards: { verdict: "FAIL", rationale: "One money rule is broken." },
        spec: { verdict: "FAIL", rationale: "The refund window is missing." },
      },
      specification: {
        scope: "Phase 1 refunds.",
        spec: { status: "present", sha256: "d".repeat(64), bytes: 120, read: "complete" },
      },
      findings: [
        ...report.findings,
        {
          axis: "spec",
          severity: "blocking",
          title: "Refund window not enforced",
          detail: "Refunds after 30 days are accepted.",
          location: { path: "src/payments.py", line: 43 },
          requirement: { source: "SPEC", quote: "Refunds are allowed within 30 days." },
        },
      ],
    }));

    expect(body).toContain("## ❌ Failed: 2 blocking issues");
    expect(body).toContain("**[blocking · standards]** Zero refund accepted");
    expect(body).toContain("**[blocking · spec]** Refund window not enforced");
    expect(body).toContain("_Spec review: **FAIL**. The refund window is missing._");
    expect(body).toContain("Spec: present in the PR description, 120 bytes, read complete.");
    expect(comments.find((comment) => comment.line === 43)?.body).toContain(
      'SPEC: "Refunds are allowed within 30 days."',
    );
  });

  it("states that a person with write access confirmed a review without a spec", async () => {
    const { body } = await publishedReview((report) => ({
      ...report,
      specification: { spec: { status: "absent", confirmedBy: "octo-maintainer" } },
    }));

    expect(body).toContain(
      "_No spec: octo-maintainer, a person with write access, confirmed a review without a spec._",
    );
  });

  it("shows the review's summary as plain text under the merge confidence", async () => {
    const { body } = await publishedReview((report) => ({
      ...report,
      summary: "A zero refund reaches the payment provider.",
    }));

    expect(body).toContain(
      "### Merge confidence 2/5: do not merge yet\n\nA zero refund reaches the payment provider.\n",
    );
    expect(body).not.toContain("<sub>");
  });

  it.each([
    [1, "do not merge"],
    [3, "merge with care"],
    [4, "safe to merge; read the notes"],
    [5, "safe to merge"],
  ])("says what a merge confidence of %i means", async (score, advice) => {
    const { body } = await publishedReview((report) => ({
      ...report,
      confidence: { ...report.confidence, score },
    }));

    expect(body).toContain(`### Merge confidence ${score}/5: ${advice}\n`);
  });

  it("names the one note of an approval in its headline", async () => {
    const { body } = await publishedReview((report) => ({
      ...report,
      verdict: "PASS",
      findings: [note({ title: "Name the limit", location: { path: "src/payments.py" } })],
    }));

    expect(body).toContain("## ✅ Approved, with notes: Name the limit");
  });
});

describe("model-written text in the review", () => {
  const withFinding = (finding: Partial<ReviewFinding>, extra: Partial<ReviewReport> = {}) =>
    publishedReview((report) => ({
      ...report,
      findings: [{ ...(report.findings[0] as ReviewFinding), ...finding }],
      ...extra,
    }));

  it("does not let an entity spell a mention or a tag", async () => {
    const { comments } = await withFinding({
      detail: "Ask &#64;octocat or &commat;octocat &lt;b>",
    });

    expect(comments[0]?.body).toContain("Ask &amp;#64;octocat or &amp;commat;octocat &amp;lt;b>");
  });

  it("keeps code spans as written and shows a lone backtick as text", async () => {
    const { comments } = await withFinding({
      detail: "Call `notify(@octocat)` here, not ` <img src=x> @a",
    });

    expect(comments[0]?.body).toContain(
      "Call `notify(@octocat)` here, not &#96; &lt;img src=x> @​a",
    );
  });

  it("does not let an unclosed fence swallow the rest of the review", async () => {
    const { body } = await publishedReview((report) => {
      const { location: _location, ...unplaced } = report.findings[0] as ReviewFinding;
      return {
        ...report,
        findings: [{ ...unplaced, detail: "```\n@octocat" }],
        limitations: ["After."],
      };
    });

    expect(body).toContain("  &#96;&#96;&#96;\n  @​octocat");
    expect(body).toContain("- After.");
  });

  it("keeps a closed fence as written", async () => {
    const { comments } = await withFinding({
      detail: "Like this:\n```ts\nnotify(@octocat) < 1\n```",
    });

    expect(comments[0]?.body).toContain("```ts\nnotify(@octocat) < 1\n```");
  });

  it("keeps a model-written title on its headline", async () => {
    const { body } = await withFinding({ title: "Zero refund\n## Approved" });

    expect(body).toContain("## ❌ Failed: Zero refund ## Approved\n");
  });

  it("cuts a long comment before escaping, so no code span is split open", async () => {
    const { comments } = await withFinding({
      detail: "`".repeat(3_100) + " `<b>`".repeat(150),
    });

    const body = comments[0]?.body ?? "";
    expect(body.length).toBeLessThanOrEqual(16_000);
    expect(body).toContain("…");
    expect(body).toContain("`<b>`");
    expect(body.replaceAll("`<b>`", "")).not.toContain("<");
  });
});

describe("Since the previous review", () => {
  async function previousReviewUrl() {
    const { task } = await publishedReview();
    const delivered = task.publication?.delivered;
    if (delivered === undefined || !("review" in delivered)) throw new Error("not published");
    github.updatePullRequest(REPOSITORY, PR, { headSha: NEW_HEAD });
    return delivered.review.url;
  }

  async function followUpReview(change: Change) {
    const completed = await completedTask(t, "review", {
      head: NEW_HEAD,
      report: (bound: ReportBound) => change(failingReviewReport(bound)),
    });
    await runDue(t);
    const review = github.reviews(REPOSITORY, PR).at(-1);
    return {
      ...completed,
      body: review?.body ?? "",
      comments: review?.comments ?? [],
      task: await storedTask(t, completed.taskId),
    };
  }

  const carried: ReviewFinding = {
    axis: "standards",
    severity: "blocking",
    title: "Negative zero refund still accepted",
    detail: "A -0 amount still reaches the payment provider.",
    location: { path: "src/payments.py", line: 43 },
    earlier: "E1",
  };

  const withFollowUps: Change = (report) => ({
    ...report,
    findings: [
      carried,
      note({ title: "Audit flush unchecked", location: { path: "src/payments.py", line: 94 } }),
    ],
    resolved: [{ earlier: "E2", reason: "The refund path calls the shared validator again." }],
    withdrawn: [{ earlier: "E3", reason: "The logged value is the refund id, not the amount." }],
  });

  it("lists the Resolved, Withdrawn and Still open follow-ups above the notes, with a link to the previous review", async () => {
    const url = await previousReviewUrl();

    const { body } = await followUpReview(withFollowUps);

    expect(body).toContain(
      [
        "### Since the previous review",
        "",
        `Follow-ups on the [previous review](${url}) of \`aaaaaaa\`.`,
        "",
        "**Resolved**",
        "",
        "- Validation moved out of the shared helper (`src/payments.py:12`): The refund path calls the shared validator again.",
        "",
        "**Withdrawn**",
        "",
        "- Refund amount logged in full (`src/payments.py:50`): The logged value is the refund id, not the amount.",
        "",
        "**Still open**",
        "",
        "- **[blocking · standards]** Negative zero refund still accepted (`src/payments.py:43`) (inline comment)",
        "  A -0 amount still reaches the payment provider.",
        "",
        "### Notes",
        "",
        "- **[note · standards]** Audit flush unchecked (`src/payments.py:94`) (inline comment)",
        "",
      ].join("\n"),
    );
  });

  it("lists a carried finding only under Still open, never again under Issues or Notes", async () => {
    await previousReviewUrl();

    const { body, comments } = await followUpReview(withFollowUps);

    expect(body.split("- **[blocking · standards]** Negative zero refund")).toHaveLength(2);
    expect(body).not.toContain("### Issues");
    expect(body).toContain("## ❌ Failed: Negative zero refund still accepted");
    expect(comments.map(({ line }) => line)).toEqual([43, 94]);
  });

  it("has no section when the review has no follow-ups", async () => {
    const { body } = await publishedReview();

    expect(body).not.toContain("Since the previous review");
    expect(body).toContain("### Issues");
  });

  it("escapes model-written reasons like the rest of the body", async () => {
    await previousReviewUrl();

    const { body } = await followUpReview((report) => ({
      ...withFollowUps(report),
      resolved: [{ earlier: "E2", reason: "Fixed for @octocat <b>" }],
    }));

    expect(body).toContain("Fixed for @\u200boctocat &lt;b>");
  });

  it("shortens an oversized review by its follow-ups too, keeping the section's link", async () => {
    const url = await previousReviewUrl();

    const { body, taskId } = await followUpReview((report) => ({
      ...withFollowUps(report),
      findings: [
        { ...carried, detail: `Still open: ${"d".repeat(3900)}` },
        ...Array.from({ length: 30 }, (_, n) => ({
          ...note({ title: `Long note ${n}`, location: { path: "src/payments.py", line: 12 } }),
          detail: `Note ${n}: ${"d".repeat(3900)}`,
        })),
      ],
    }));

    expect(body.length).toBeLessThanOrEqual(60_000);
    expect(body).toContain(`[previous review](${url})`);
    expect(body).toContain("Refund amount logged in full");
    expect(body).toContain("Negative zero refund still accepted");
    expect(body).not.toContain("Long note 29");
    expect(body).toContain(`full report is attached to Board task ${taskId}`);
  });

  it("withholds a review whose follow-ups name an Earlier finding the Previous review does not have", async () => {
    await previousReviewUrl();

    const { task } = await followUpReview((report) => ({
      ...withFollowUps(report),
      withdrawn: [{ earlier: "E4", reason: "No longer relevant." }],
    }));

    expect(task.publication).toMatchObject({
      status: "withheld",
      cause: "report",
      reason: "the report follows up E4, which the Previous review does not have",
    });
  });

  it("withholds a review with follow-ups when the task has no Previous review", async () => {
    github.updatePullRequest(REPOSITORY, PR, { headSha: NEW_HEAD });

    const { task } = await followUpReview(withFollowUps);

    expect(task.publication).toMatchObject({
      status: "withheld",
      cause: "report",
      reason: "the report has follow-ups, but the task has no Previous review",
    });
    expect(github.reviews(REPOSITORY, PR)).toEqual([]);
  });

  it("withholds a review with follow-ups when the Previous review's report file is gone", async () => {
    const { task: previous } = await publishedReview();
    github.updatePullRequest(REPOSITORY, PR, { headSha: NEW_HEAD });
    const { taskId } = await completedTask(t, "review", {
      head: NEW_HEAD,
      report: (bound: ReportBound) => withFollowUps(failingReviewReport(bound)),
    });
    const report = previous.result?.report;
    if (report === undefined) throw new Error("no report");
    await t.run((ctx) => ctx.storage.delete(report));
    await runDue(t);

    expect((await storedTask(t, taskId)).publication).toMatchObject({
      status: "withheld",
      cause: "report",
      reason:
        "the Previous review could not be read: The Previous review's report file could not be read.",
    });
  });
});
