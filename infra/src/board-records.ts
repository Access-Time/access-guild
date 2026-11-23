import type { Board, MessageView, ThreadView } from "@vercel/board";

/**
 * The reviewer's task-thread records as acceptance reads and stands in for them. It mirrors the
 * reviewer runtime's rule (`agents/reviewer/src/review-attempts.ts`; agents are not imported
 * here): each reviewer reply carries one record, the fenced JSON block that ends it, and text
 * before it (a report's summary, a question) is never read as a record, whatever it quotes.
 */

/** A record block as the reviewer writes one: the fence, then pretty-printed JSON. */
export const fenced = (kind: string, data: unknown) =>
  ["```" + kind, JSON.stringify(data, null, 2), "```"].join("\n");

/** The record of `kind` that ends `text`, if that is how it ends. */
export function trailingRecord(text: string, kind: string): Record<string, unknown> | undefined {
  const body = text.match(
    new RegExp(`(?:^|\\n)\`\`\`${kind}\\n((?:(?!\`\`\`)[^\\n]*\\n)*?)\`\`\`$`),
  )?.[1];
  if (body === undefined) return undefined;
  try {
    return JSON.parse(body) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

/** Each reply's record of `kind`, in thread order. */
export const recordsIn = (replies: MessageView[], kind: string): Record<string, unknown>[] =>
  replies.flatMap((reply) => {
    const found = trailingRecord(reply.text, kind);
    return found ? [found] : [];
  });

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
