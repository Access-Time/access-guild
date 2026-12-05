import type { Board, MessageView } from "@vercel/board";
import { z } from "zod";

export const PUBLICATION_RECORD_SCHEMA = "access-guild.review-publication/v1";
export const PUBLICATION_LABEL = "publication";
export const DEFAULT_MAX_DELIVERY_ATTEMPTS = 5;

export const publicationStatus = z.enum(["pending", "published", "withheld", "failed"]);
export type PublicationStatus = z.infer<typeof publicationStatus>;

export const publicationCause = z.enum([
  "authority",
  "report",
  "stale",
  "config",
  "permission",
  "github",
  "unavailable",
]);

export const deliveryTrigger = z.enum(["watcher"]);
export type DeliveryTrigger = z.infer<typeof deliveryTrigger>;

export const publicationRecord = z
  .object({
    schema: z.literal(PUBLICATION_RECORD_SCHEMA),
    status: publicationStatus,
    taskId: z.string(),
    completionEpoch: z.number().int().nonnegative(),
    delivery: z
      .object({
        attempt: z.number().int().positive(),
        by: deliveryTrigger,
        run: z.string(),
      })
      .strict()
      .optional(),
    attemptId: z.string().optional(),
    requestId: z.string().optional(),
    reportSha256: z.string().optional(),
    marker: z.string().optional(),
    repository: z.string().optional(),
    pullRequest: z.number().int().positive().optional(),
    reviewedHead: z.string().optional(),
    review: z
      .object({
        id: z.number().int().positive(),
        url: z.string(),
        commitId: z.string(),
        inlineComments: z.number().int().nonnegative(),
        summaryOnlyFindings: z.number().int().nonnegative(),
      })
      .strict()
      .optional(),
    walkthrough: z
      .object({
        commentId: z.number().int().positive(),
        url: z.string(),
        updated: z.boolean(),
      })
      .strict()
      .optional(),
    cause: publicationCause.optional(),
    reason: z.string().optional(),
    at: z.string(),
  })
  .strict()
  .superRefine((record, ctx) => {
    const delivered = (record.review === undefined ? 0 : 1) + (record.walkthrough ? 1 : 0);
    if ((record.status === "published" ? 1 : 0) !== delivered) {
      ctx.addIssue({
        code: "custom",
        message:
          "a published record, and only one, carries the GitHub review or the walkthrough comment",
      });
    }
  });

export type PublicationRecord = z.infer<typeof publicationRecord>;

const BLOCK = /\n```review-publication\n([^`]*)\n```$/;

export function formatPublicationRecord(record: PublicationRecord, summary: string): string {
  return `${summary}\n\n\`\`\`review-publication\n${JSON.stringify(publicationRecord.parse(record))}\n\`\`\``;
}

export function publicationRecords(
  replies: readonly MessageView[],
  by?: string,
): PublicationRecord[] {
  return replies.flatMap((reply) => {
    if (by !== undefined && reply.by.actor !== by) return [];
    const record = publicationRecordOf(reply);
    return record ? [record] : [];
  });
}

export function publicationRecordOf(reply: Pick<MessageView, "text">): PublicationRecord | null {
  const block = reply.text.match(BLOCK)?.[1];
  if (!block) return null;
  try {
    return publicationRecord.parse(JSON.parse(block));
  } catch {
    return null;
  }
}

const THREAD_PAGE = 100;
const MAX_THREAD_PAGES = 30;

export async function threadReplies(board: Board, taskId: string): Promise<MessageView[]> {
  const replies: MessageView[] = [];
  let after = taskId;
  for (let page = 0; page < MAX_THREAD_PAGES; page++) {
    const read = await board.thread(taskId, { limit: THREAD_PAGE, after });
    replies.push(...read.replies);
    const last = read.replies.at(-1)?.id;
    if (read.replies.length < THREAD_PAGE || !last || last === after) break;
    after = last;
  }
  return replies;
}
