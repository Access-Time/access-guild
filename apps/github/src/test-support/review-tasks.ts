import type { Board } from "@vercel/board";
import type { PullRequestFixture } from "./github-double.ts";

/** A head the PR had before its current one. */
const OLDER_HEAD = "0".repeat(40);

/**
 * Review tasks of the PR's older heads that its current head already superseded, made by the
 * bridge producer behind `bridge`, as a PR with many pushes accumulates them. They are finished
 * and labelled, so supersession leaves them be; they still count toward the PR's task list.
 */
export async function seedEarlierReviews(
  bridge: Board,
  pr: PullRequestFixture,
  count: number,
  channel = "review",
): Promise<void> {
  for (let n = 0; n < count; n++) {
    const { task } = await bridge.tasks.create(channel, {
      text: "earlier review",
      labels: {
        kind: "review",
        repository: `${pr.owner}/${pr.repo}`,
        pr: String(pr.number),
        head: OLDER_HEAD,
        trigger: "automatic",
        "superseded-by": pr.headSha,
      },
      noSync: true,
    });
    await bridge.tasks.cancel(task.id, `superseded by head ${pr.headSha}`);
  }
}
