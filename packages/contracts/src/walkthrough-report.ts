import { z } from "zod";
import { externalEvidence, reportBinding } from "./report-binding.ts";

export const WALKTHROUGH_REPORT_SCHEMA = "access-guild.walkthrough-report/v2";

export const WALKTHROUGH_LIMITS = { body: 56_000, externalEvidence: 1 } as const;

const text = (max: number) => z.string().trim().min(1).max(max);

const markdown = (max: number) =>
  text(max).refine((value) => (value.match(/^\s*```/gm)?.length ?? 0) % 2 === 0, {
    message: "every code fence must be closed",
  });

export const walkthrough = z.object({ body: markdown(WALKTHROUGH_LIMITS.body) }).strict();

export type Walkthrough = z.infer<typeof walkthrough>;

export const walkthroughReport = z
  .object({
    schema: z.literal(WALKTHROUGH_REPORT_SCHEMA),
    binding: reportBinding,
    walkthrough,
    externalEvidence: z.array(externalEvidence).max(WALKTHROUGH_LIMITS.externalEvidence),
    sessions: z.array(text(128)).max(20),
  })
  .strict();

export type WalkthroughReport = z.infer<typeof walkthroughReport>;

export function parseWalkthroughReport(value: unknown): WalkthroughReport {
  return walkthroughReport.parse(value);
}
