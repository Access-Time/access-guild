import type { WalkthroughReport } from "@access-guild/contracts/walkthrough-report";
import type { Delivered, PublicationTarget } from "./publication-target.ts";
import { renderWalkthrough } from "./review-body.ts";

export async function publishWalkthrough(
  report: WalkthroughReport,
  target: PublicationTarget,
): Promise<Delivered> {
  const { request } = target.task;
  const repository = request.subject.repository.fullName;
  const number = request.subject.pullRequest.number;
  target.checkNotSuperseded();
  const session = await target.connect();
  const { github, token } = session;
  await target.checkPullRequest(session);
  const body = renderWalkthrough({
    walkthrough: report.walkthrough,
    externalEvidence: report.externalEvidence,
    headSha: report.binding.pullRequest.headSha,
    marker: target.marker,
  });
  const bot = await github.botLogin();
  const found = await github.findOwnIssueComment(token, repository, number, bot, target.marker);
  const comment = found
    ? await github.updateIssueComment(token, repository, found.id, body)
    : await github.createIssueComment(token, repository, number, body);
  return { walkthrough: { commentId: comment.id, url: comment.url, updated: found !== undefined } };
}
