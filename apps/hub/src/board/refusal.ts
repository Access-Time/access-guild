import { ConvexError } from "convex/values";

export type RefusalCode = "key-refused" | "role-refused";

export type Refusal = { code: RefusalCode; reason: string };

export function refuse(code: RefusalCode, reason: string): never {
  throw new ConvexError<Refusal>({ code, reason });
}
