import type { AgentRole } from "@access-guild/contracts/agent-roles";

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

export class BoardRefusal extends Error {
  readonly code: RefusalCode;
  readonly reason: string;

  constructor(code: RefusalCode, reason: string) {
    super(`${code}: ${reason}`);
    this.name = "BoardRefusal";
    this.code = code;
    this.reason = reason;
  }
}

export const refusalOf = (error: unknown, ...codes: RefusalCode[]): BoardRefusal | null =>
  error instanceof BoardRefusal && (codes.length === 0 || codes.includes(error.code))
    ? error
    : null;

export type TaskKind = "review" | "explain";

export type TaskState = "ready" | "claimed" | "completed" | "failed" | "canceled";

export interface ExecutionBudget {
  deadlineMs?: number;
  startedAt?: number;
  counted: number;
  maxAttempts: number;
  releasedMs: number;
  releasedAt?: number;
}

export type ClaimAnswer =
  | {
      status: "claimed";
      epoch: number;
      until: number;
      request: unknown;
      budget: ExecutionBudget;
      attempts: number;
    }
  | { status: "already-claimed" }
  | { status: "not-claimable"; state: TaskState };

export interface HeldTask {
  taskId: string;
  epoch: number;
}

export type AttemptOutcome = "transient" | "released" | "failed" | "lost";

export type ReleaseCause = "transient" | "paused";

export type CompletionSummary =
  | {
      kind: "review";
      verdict: "PASS" | "FAIL" | "INCOMPLETE";
      confidence: number;
      findings: { severity: string; count: number }[];
    }
  | { kind: "explain" };

export interface RepositoryGrant {
  token: string;
  expiresAt: string;
  repository: { id: number; fullName: string; cloneUrl: string };
  permissions: Record<string, "read">;
  apiUrl: string;
}

export interface BoardClient {
  whoami(): Promise<{ machine: string; role: AgentRole }>;
  watchClaimable(
    onTask: (taskId: string | null) => void,
    onError: (error: unknown) => void,
  ): () => void;
  claim(input: { taskId: string; leaseMs: number; deadlineMs: number }): Promise<ClaimAnswer>;
  startAttempt(held: HeldTask): Promise<{ attemptId: string; n: number; budget: ExecutionBudget }>;
  endAttempt(
    input: HeldTask & {
      attemptId: string;
      outcome: AttemptOutcome;
      cause?: string;
      sessions: string[];
    },
  ): Promise<void>;
  renew(input: HeldTask & { leaseMs: number }): Promise<{ until: number }>;
  release(input: HeldTask & { reason: string; cause: ReleaseCause }): Promise<void>;
  fail(input: HeldTask & { reason: string; marker?: "review-incomplete" }): Promise<void>;
  uploadReport(input: HeldTask & { body: Uint8Array }): Promise<string>;
  complete(
    input: HeldTask & {
      attemptId: string;
      storageId: string;
      sha256: string;
      summary: CompletionSummary;
    },
  ): Promise<void>;
  repositoryAccess(held: HeldTask): Promise<RepositoryGrant>;
  close(): Promise<void>;
}
