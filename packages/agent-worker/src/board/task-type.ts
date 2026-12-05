export type Subject = Record<string, unknown>;

export type Binding<S extends Subject> = S & { attemptId: string };

export type Snapshot = Record<string, unknown>;

export interface StoredResultRef {
  message: string;
  attachment: string;
  sha256: string;
}

export interface TaskType<Request, S extends Subject, Output, Result> {
  kind: string;
  names: {
    worker: string;
    result: string;
    subject: string;
    worked: string;
    snapshot: string;
  };
  parseRequest(text: string): Request;
  subject(taskId: string, request: Request): S;
  describe(subject: S): string;
  snapshot(data: Record<string, unknown>): Snapshot | null;
  bind(output: Output, binding: Binding<S>): Result;
  parseResult(value: unknown): Result;
  bindingOf(result: Result): Record<string, unknown>;
  summary(result: Result): string;
  outcome(result: Result): string;
  completion(result: Result, stored: StoredResultRef): string;
}
