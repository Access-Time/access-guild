import type { Board, ThreadView } from "@vercel/board";

const THREAD_PAGE = 200;

/**
 * A task thread with every reply, oldest first: Board answers the replies after a message of
 * the thread (the root, then the last reply read), and without one only the newest.
 */
export async function wholeThread(
  board: Board,
  id: string,
): Promise<Pick<ThreadView, "message" | "replies">> {
  let page = await board.thread(id, { after: id, limit: THREAD_PAGE });
  const { message } = page;
  const replies = [...page.replies];
  while (page.replies.length === THREAD_PAGE) {
    const after = replies.at(-1)?.id ?? id;
    page = await board.thread(id, { after, limit: THREAD_PAGE });
    // A page that reads on from nowhere new ends the read.
    if (page.replies.at(-1)?.id === after) break;
    replies.push(...page.replies);
  }
  return { message, replies };
}
