import { EXPLAIN_TASK_KIND } from "@access-guild/contracts/pull-request-task";
import {
  parseWalkthroughReport,
  parseWalkthroughResult,
  type WalkthroughReport,
  type WalkthroughResult,
} from "@access-guild/contracts/walkthrough-report";
import {
  type AcceptedResult,
  type Delivered,
  type PublicationKind,
  type PublicationTarget,
  publicationKind,
} from "./publication.ts";
import { renderWalkthrough, walkthroughMarker } from "./review-body.ts";

export const walkthroughPublication: PublicationKind = publicationKind({
  taskKind: EXPLAIN_TASK_KIND,
  agent: {
    role: "explainer",
    setting: "BOARD_EXPLAINER_ACTOR",
    actor: (config) => config.explainerActor,
  },
  reportName: "walkthrough report",
  parseResult: parseWalkthroughResult,
  parseReport: parseWalkthroughReport,
  marker: ({ report }) =>
    walkthroughMarker(report.binding.repository.fullName, report.binding.pullRequest.number),
  deliver: upsertWalkthrough,
  attempts: { recordPrefix: "walkthrough", locked: false },
  wording: {
    notPublished: "Walkthrough not published to GitHub",
    delivery: "GitHub delivery of the walkthrough",
    publishes: "the walkthrough",
    covers: "the walkthrough",
    targetRepository: "the explained repository",
  },
});

async function upsertWalkthrough(
  { request, report }: AcceptedResult<WalkthroughResult, WalkthroughReport>,
  target: PublicationTarget,
): Promise<Delivered> {
  const repository = request.repository.fullName;
  const number = request.pullRequest.number;
  const head = report.binding.pullRequest.headSha;
  target.checkNotSuperseded();
  const session = await target.connect();
  const { github, token } = session;
  await target.checkPullRequest(session);
  const body = renderWalkthrough({
    walkthrough: report.walkthrough,
    externalEvidence: report.externalEvidence,
    headSha: head,
    marker: target.marker,
  });
  const bot = await github.botLogin();
  const found = await github.findOwnIssueComment(token, repository, number, bot, target.marker);
  const comment = found
    ? await github.updateIssueComment(token, repository, found.id, body)
    : await github.createIssueComment(token, repository, number, body);
  const updated = found !== undefined;
  return {
    summary: `Published the walkthrough of ${head} to GitHub: ${comment.url}${updated ? " (the PR's walkthrough comment, updated)" : ""}`,
    record: { walkthrough: { commentId: comment.id, url: comment.url, updated } },
    details: { commentId: comment.id, updated },
  };
}
