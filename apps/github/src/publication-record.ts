import type { MessageView } from "@vercel/board";
import { z } from "zod";

/**
 * The publication status the GitHub bridge records on a review task: a reply in the task's
 * thread that ends with one fenced `review-publication` block, plus the task's `publication`
 * label with the latest status. It is separate from the task's completion and from the report's
 * code verdict. Only records written by the bridge's publisher actor count.
 *
 * Each delivery attempt starts with a `pending` record, which is also its lock: its reply id is
 * the attempt's own, so two runs racing for the same attempt cannot both proceed. It ends with a
 * `published`, `withheld` or `failed` record, or with a `pending` record whose cause is
 * `unavailable` (a transient failure the next run retries). An attempt with only its start
 * record was interrupted once it is older than any run can last.
 */
export const PUBLICATION_RECORD_SCHEMA = "access-guild.review-publication/v1";
/** Label on the review task root carrying the latest publication status. */
export const PUBLICATION_LABEL = "publication";

export const publicationStatus = z.enum(["pending", "published", "withheld", "failed"]);
export type PublicationStatus = z.infer<typeof publicationStatus>;

/** Why delivery did not proceed, so an operator can tell what to fix. */
export const publicationCause = z.enum([
  /** The completion or report is not authority to publish (producer, reviewer, binding). */
  "authority",
  /** The accepted report could not be read, or the contract rejects it. */
  "report",
  /** The reviewed head is no longer the PR's head, the task was superseded or the PR closed. */
  "stale",
  /** The bridge's own settings are missing or wrong. */
  "config",
  /** The App installation lacks a permission or access. */
  "permission",
  /** GitHub refused the review. */
  "github",
  /** GitHub did not answer, or answered a retryable error: publication recovery retries. */
  "unavailable",
]);

/** What started a delivery attempt. */
export const deliveryTrigger = z.enum([
  /** The publication watcher, woken by the task's completion. */
  "watcher",
  /** The scheduled publication recovery run (Vercel Cron). */
  "scheduled",
  /** Publication recovery the operator ran on demand, after a deploy or a fix. */
  "operator",
]);
export type DeliveryTrigger = z.infer<typeof deliveryTrigger>;

export const publicationRecord = z
  .object({
    schema: z.literal(PUBLICATION_RECORD_SCHEMA),
    status: publicationStatus,
    taskId: z.string(),
    /** Board's completion of the task this record answers: its claim epoch. */
    completionEpoch: z.number().int().nonnegative(),
    /** The delivery attempt this record belongs to, numbered per completion from 1. */
    delivery: z
      .object({
        attempt: z.number().int().positive(),
        by: deliveryTrigger,
        /** The run that made the attempt; a lock another run took names another run. */
        run: z.string(),
      })
      .strict()
      .optional(),
    attemptId: z.string().optional(),
    requestId: z.string().optional(),
    reportSha256: z.string().optional(),
    /**
     * The durable reconciliation identity: written into the GitHub review body, so the review a
     * publication made can be found on the PR again whatever Board recorded.
     */
    marker: z.string().optional(),
    repository: z.string().optional(),
    pullRequest: z.number().int().positive().optional(),
    reviewedHead: z.string().optional(),
    /** The GitHub review as GitHub confirmed it; present exactly when `published`. */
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
    cause: publicationCause.optional(),
    reason: z.string().optional(),
    at: z.string(),
  })
  .strict()
  .superRefine((record, ctx) => {
    if ((record.status === "published") !== (record.review !== undefined)) {
      ctx.addIssue({
        code: "custom",
        message: "a published record, and only one, carries the confirmed GitHub review",
      });
    }
  });

export type PublicationRecord = z.infer<typeof publicationRecord>;

const BLOCK = /\n```review-publication\n([^`]*)\n```$/;

/** A record's reply text: a readable line, then the record as the reply's trailing block. */
export function formatPublicationRecord(record: PublicationRecord, summary: string): string {
  return `${summary}\n\n\`\`\`review-publication\n${JSON.stringify(publicationRecord.parse(record))}\n\`\`\``;
}

/**
 * The publication records among a task thread's replies, oldest first. With `by`, only records
 * that actor wrote: anyone can post a reply that looks like one.
 */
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

/** The publication record a reply carries, or null. It says nothing about who wrote it. */
export function publicationRecordOf(reply: Pick<MessageView, "text">): PublicationRecord | null {
  const block = reply.text.match(BLOCK)?.[1];
  if (!block) return null;
  try {
    return publicationRecord.parse(JSON.parse(block));
  } catch {
    return null;
  }
}
