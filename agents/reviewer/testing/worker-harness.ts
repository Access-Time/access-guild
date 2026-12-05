import {
  admitPullRequestTask,
  reviewRequest,
} from "@access-guild/agent-worker/testing/review-request";
import type { ReviewRequest } from "@access-guild/contracts";
import { REVIEW_TASK_KIND } from "@access-guild/contracts/pull-request-task";
import type { Board } from "@vercel/board";
import type { ReviewReportFields } from "../src/report-checks.ts";

export const failingReview: ReviewReportFields = {
  verdict: "FAIL",
  confidence: { score: 4, rationale: "The defect is visible in the diff." },
  explanation: "Adds a refund path without validating the amount.",
  coverage: { standards: "performed", spec: "unavailable" },
  findings: [
    {
      axis: "standards",
      severity: "blocking",
      title: "Zero refund accepted",
      detail: "A zero amount reaches the payment provider.",
      location: { path: "src/payments.py", line: 42 },
    },
  ],
  limitations: ["Static inspection only."],
  sessions: ["ses_review_1"],
  inspection: { files: ["src/payments.py"], gaps: [] },
};

export const admitReviewTask = (
  producer: Board,
  request: ReviewRequest = reviewRequest(),
  channel = "review",
) => admitPullRequestTask(producer, REVIEW_TASK_KIND, request, channel);
