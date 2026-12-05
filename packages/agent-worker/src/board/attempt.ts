export interface AttemptInput<Request> {
  request: Request;
  taskId: string;
  attemptId: string;
  signal: AbortSignal;
  recordSession(sessionId: string): void;
}

export type RunAttempt<Request, Output> = (input: AttemptInput<Request>) => Promise<Output>;

export const PAIR_AGAIN_INSTRUCTION = "Pair this machine again with `pnpm factory setup`.";

export function fixThenResume(fix: string): string {
  return `Fix it (${fix}), then run \`pnpm factory resume\`.`;
}

export type AttemptErrorKind = "auth" | "config" | "access-refused" | "needs-input";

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

export class AttemptStopped extends Error {
  readonly why: "claim-lost" | "deadline" | "stopping";

  constructor(why: "claim-lost" | "deadline" | "stopping", message: string) {
    super(message);
    this.name = "AttemptStopped";
    this.why = why;
  }
}
