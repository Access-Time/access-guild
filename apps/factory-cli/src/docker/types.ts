import { z } from "zod";

export const inspectedContainer = z.object({
  Id: z.string(),
  State: z.object({ StartedAt: z.string() }),
  Config: z.object({
    Labels: z.record(z.string(), z.string()).nullable(),
  }),
});

export type InspectedContainer = z.infer<typeof inspectedContainer>;
