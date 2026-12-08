import { z } from "zod";

export const REFUSAL_CODES = [
  "key-refused",
  "role-refused",
  "claim-lost",
  "budget-spent",
  "report-refused",
  "repository-refused",
  "hub-misconfigured",
  "github-unavailable",
] as const;

export type RefusalCode = (typeof REFUSAL_CODES)[number];

export const refusal = z.object({ code: z.enum(REFUSAL_CODES), reason: z.string() });

export type Refusal = z.infer<typeof refusal>;
