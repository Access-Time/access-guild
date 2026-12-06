import type { Refusal, RefusalCode } from "@access-guild/contracts/refusal";
import { ConvexError } from "convex/values";

export function refuse(code: RefusalCode, reason: string): never {
  throw new ConvexError<Refusal>({ code, reason });
}
