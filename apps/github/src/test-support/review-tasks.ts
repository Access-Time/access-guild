import type { Board } from "@vercel/board";
import type { PullRequestFixture } from "./github-double.ts";

/**
 * Earlier manual review tasks of the PR's current head, made by the bridge producer behind
 * `bridge`, as a busy PR accumulates them. They are not obsolete, so supersession leaves them be.
 */
export async function seedManualReviews(
  bridge: Board,
  pr: PullRequestFixture,
  count: number,
  channel = "review",
): Promise<void> {
  for (let n = 0; n < count; n++) {
    await bridge.tasks.create(channel, {
      text: "earlier manual review",
      labels: {
        kind: "review",
        repository: `${pr.owner}/${pr.repo}`,
        pr: String(pr.number),
        head: pr.headSha,
        trigger: "manual",
      },
      noSync: true,
    });
  }
}
