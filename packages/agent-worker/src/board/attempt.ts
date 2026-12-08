import type { BoardRefusal } from "./board-client.ts";

export interface AttemptInput<Request> {
  request: Request;
  taskId: string;
  epoch: number;
  attemptId: string;
  signal: AbortSignal;
  recordSession(sessionId: string): void;
}

export type RunAttempt<Request, Output> = (input: AttemptInput<Request>) => Promise<Output>;

export function fixThenResume(fix: string): string {
  return `Fix it (${fix}), then run \`pnpm factory resume\`.`;
}

export type AttemptErrorKind = "auth" | "config" | "access-refused";

export class AttemptError extends Error {
  readonly kind: AttemptErrorKind;
  readonly fix: string;

  constructor(kind: AttemptErrorKind, message: string, fix = "`pnpm factory bootstrap`") {
    super(message);
    this.name = "AttemptError";
    this.kind = kind;
    this.fix = fix;
  }
}

export class ModelCallFailed extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ModelCallFailed";
  }
}

export type StopCause = "claim-lost" | "deadline" | "stopping" | "refused";

export class AttemptStopped extends Error {
  readonly why: StopCause;
  readonly refusal: BoardRefusal | undefined;

  constructor(why: StopCause, message: string, refusal?: BoardRefusal) {
    super(message);
    this.name = "AttemptStopped";
    this.why = why;
    this.refusal = refusal;
  }
}
