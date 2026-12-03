/**
 * What a worker task is bound to, without the attempt: the task, its request and the fixed
 * input the request pins (the reviewer: request, repository and PR snapshot). It is spread into
 * the records the worker writes, so it must be plain JSON.
 */
export type Subject = Record<string, unknown>;

/** What one work attempt is bound to: its subject and the attempt. */
export type Binding<S extends Subject> = S & { attemptId: string };

/**
 * What makes two attempts work the same thing (the reviewer: request id, head and base commit).
 * Plain JSON, compared by value; an attempt only resumes, and a stored result only counts, for
 * the same snapshot.
 */
export type Snapshot = Record<string, unknown>;

/** A stored result as the completion names it: the reply, its attachment and the bytes' digest. */
export interface StoredResultRef {
  message: string;
  attachment: string;
  sha256: string;
}

/**
 * How an agent's tasks look on Board and what its attempts produce: everything the Board worker
 * does not decide itself. The words appear on Board in record kinds and reply text, which other
 * capabilities and in-flight tasks read, so an agent never changes them once its tasks exist.
 */
export interface TaskType<Request, S extends Subject, Output, Result> {
  /**
   * The task kind: the `kind` label of the agent's tasks, and the prefix of attempt ids
   * (`<kind>-<task>-e<epoch>-a<n>`) and of every record kind (`<kind>-attempt`, …).
   */
  kind: string;
  /** Words reply text uses, each a lower-case noun or participle. */
  names: {
    /** The agent itself: "reviewer". */
    worker: string;
    /** What an attempt produces, also in record kinds and the attachment name: "report". */
    result: string;
    /** What a task works on: "change". */
    subject: string;
    /** The kind's past participle: "reviewed". */
    worked: string;
    /** What attempts of one task must share: "PR snapshot". */
    snapshot: string;
  };
  /** The task's request from its text; throws when the text is no valid request. */
  parseRequest(text: string): Request;
  /** What attempts of the task are bound to. */
  subject(taskId: string, request: Request): S;
  /** The subject in a sentence: "acme/web#3 at <sha>". */
  describe(subject: S): string;
  /**
   * The snapshot a subject, or a record that spread one, names; null when it names none. The
   * worker compares snapshots by value.
   */
  snapshot(data: Record<string, unknown>): Snapshot | null;
  /** The result an attempt's output makes, bound to `binding`; throws when its contract rejects it. */
  bind(output: Output, binding: Binding<S>): Result;
  /** A stored result read back on recovery; throws when its contract rejects it. */
  parseResult(value: unknown): Result;
  /** The binding a result carries, compared with the task's by value. */
  bindingOf(result: Result): Record<string, unknown>;
  /** The readable text before a stored result's record; the attachment carries the whole result. */
  summary(result: Result): string;
  /** The result's outcome in a word, for the worker's log: "FAIL". */
  outcome(result: Result): string;
  /** The task's completion text, naming the stored result that completion accepts. */
  completion(result: Result, stored: StoredResultRef): string;
}
