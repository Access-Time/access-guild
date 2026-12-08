import type { CompletionSummary, TaskKind } from "./board-client.ts";

export type Subject = Record<string, unknown>;

export type Binding<S extends Subject> = S & { attemptId: string };

export interface StoredResultRef {
  storageId: string;
  sha256: string;
}

export interface TaskType<Request, S extends Subject, Output, Result> {
  kind: TaskKind;
  names: {
    worker: string;
    result: string;
    worked: string;
  };
  parseRequest(request: unknown): Request;
  subject(taskId: string, request: Request): S;
  describe(subject: S): string;
  bind(output: Output, binding: Binding<S>): Result;
  outcome(result: Result): string;
  completion(result: Result): CompletionSummary;
}
