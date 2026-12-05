import type { Board } from "@vercel/board";
import type { PullRequestFixture } from "./github-double.ts";

const OLDER_HEAD = "0".repeat(40);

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
