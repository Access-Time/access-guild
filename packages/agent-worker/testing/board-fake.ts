import { createHash, randomBytes } from "node:crypto";
import { type AgentRole, taskKindOf } from "@access-guild/contracts/agent-roles";
import type { RefusalCode } from "@access-guild/contracts/refusal";
import {
  type ReportBinding,
  sameBinding,
  taskBinding,
} from "@access-guild/contracts/report-binding";
import { type ReviewReport, reviewReport } from "@access-guild/contracts/review-report";
import type { TaskRequest } from "@access-guild/contracts/task-request";
import { walkthroughReport } from "@access-guild/contracts/walkthrough-report";
import {
  type AttemptOutcome,
  type BoardClient,
  BoardRefusal,
  type ClaimAnswer,
  type CompletionSummary,
  type ExecutionBudget,
  type HeldTask,
  type PreviousReview,
  type RepositoryGrant,
  type TaskKind,
  type TaskState,
} from "../src/board/board-client.ts";
import { pullRequestTaskRequest } from "./pull-request-task-request.ts";

const MINUTE = 60_000;
const DEADLINE_BOUNDS = { name: "deadlineMs", min: MINUTE, max: 120 * MINUTE };
const LEASE_BOUNDS = { name: "leaseMs", min: 30_000, max: 30 * MINUTE };
const MAX_REPORT_BYTES = 10 * 1024 * 1024;

export type FakeTaskEventType =
  | "created"
  | "claimed"
  | "attempt-started"
  | "attempt-ended"
  | "released"
  | "lease-expired"
  | "completed"
  | "failed"
  | "canceled";

export interface FakeTaskEvent {
  type: FakeTaskEventType;
  agent?: string;
  epoch?: number;
  at: number;
  data?: Record<string, unknown>;
}

export interface FakeTask {
  id: string;
  kind: TaskKind;
  request: TaskRequest;
  state: TaskState;
  claim?: { agent: string; until: number; epoch: number };
  epoch: number;
  attempts: number;
  budget: ExecutionBudget;
  failure?: { reason: string; marker?: "review-incomplete" };
  result?: {
    report: string;
    sha256: string;
    attempt: string;
    epoch: number;
    review?: Omit<Extract<CompletionSummary, { kind: "review" }>, "kind">;
  };
  events: FakeTaskEvent[];
}

interface FakeAgent {
  id: string;
  machine: string;
  role: AgentRole;
  status: "active" | "revoked";
  seenAt?: number;
}

export type FakeCall = keyof Omit<BoardClient, "close" | "watchClaimable">;

export type Fault = "unreachable" | "drop-answer";

export interface BoardFake {
  machineKey(machine: string, role: AgentRole): string;
  revoke(machineKey: string): void;
  client(machineKey: string): BoardClient;
  admit(kind: TaskKind, request?: TaskRequest): string;
  cancel(taskId: string): void;
  task(taskId: string): FakeTask;
  events(taskId: string): FakeTaskEvent[];
  report(storageId: string): Uint8Array | undefined;
  calls(name?: FakeCall): { name: FakeCall; input: unknown }[];
  fault(name: FakeCall, fault: Fault, times?: number): void;
  grantRepositoryAccess(answer: (task: FakeTask) => RepositoryGrant): void;
  setPreviousReview(taskId: string, review: PreviousReview): void;
  close(): void;
}

export class ConnectionLost extends Error {
  constructor(name: string) {
    super(`connection lost during ${name}`);
    this.name = "ConnectionLost";
  }
}

const refuse = (code: RefusalCode, reason: string): never => {
  throw new BoardRefusal(code, reason);
};

const sha256Hex = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

function checkBounds(value: number, { name, min, max }: typeof LEASE_BOUNDS): void {
  if (Number.isInteger(value) && value >= min && value <= max) return;
  throw new Error(`${name} must be ${min} to ${max} ms, not ${value}.`);
}

function deadlineOf(budget: ExecutionBudget): number | undefined {
  if (budget.startedAt === undefined || budget.deadlineMs === undefined) return undefined;
  return budget.startedAt + budget.deadlineMs + budget.releasedMs;
}

function deadlinePassed(budget: ExecutionBudget, now: number): boolean {
  const deadline = deadlineOf(budget);
  return deadline !== undefined && (budget.releasedAt ?? now) >= deadline;
}

const attemptLeft = (budget: ExecutionBudget) => budget.counted < budget.maxAttempts;

function spentBudget(budget: ExecutionBudget, now: number): string | undefined {
  if (deadlinePassed(budget, now)) return "the deadline passed";
  if (!attemptLeft(budget)) return "no attempt left";
  return undefined;
}

function budgetFailure(kind: TaskKind, spent: string): NonNullable<FakeTask["failure"]> {
  const reason = `execution budget spent: ${spent}`;
  return kind === "review" ? { reason, marker: "review-incomplete" } : { reason };
}

function leaseUntil(budget: ExecutionBudget, now: number, leaseMs: number): number {
  const deadline = deadlineOf(budget);
  return deadline === undefined ? now + leaseMs : Math.min(now + leaseMs, deadline);
}

export function startBoardFake(): BoardFake {
  const agents = new Map<string, FakeAgent>();
  const tasks = new Map<string, FakeTask>();
  const reports = new Map<string, Uint8Array>();
  const watchers = new Set<() => void>();
  const expiries = new Set<NodeJS.Timeout>();
  const faults = new Map<FakeCall, { fault: Fault; times: number }>();
  const log: { name: FakeCall; input: unknown }[] = [];
  let grant: ((task: FakeTask) => RepositoryGrant) | null = null;
  const previousReviews = new Map<string, PreviousReview>();
  let sequence = 0;

  const notify = () => {
    for (const watcher of watchers) queueMicrotask(watcher);
  };

  const event = (task: FakeTask, type: FakeTaskEventType, fields: Partial<FakeTaskEvent> = {}) => {
    task.events.push({ type, at: Date.now(), ...fields });
  };

  function access(machineKey: string): FakeAgent {
    if (machineKey === "") refuse("key-refused", "no machine key");
    const agent = agents.get(machineKey);
    if (agent === undefined) return refuse("key-refused", "unknown machine key");
    if (agent.status === "revoked") refuse("key-refused", "machine key revoked");
    return agent;
  }

  function taskById(taskId: string): FakeTask {
    const task = tasks.get(taskId);
    if (task === undefined) throw new Error(`No task ${taskId}.`);
    return task;
  }

  function checkRole(agent: FakeAgent, kind: TaskKind): void {
    if (taskKindOf(agent.role) !== kind) {
      refuse("role-refused", `the ${agent.role} role does not work ${kind} tasks`);
    }
  }

  function hold(agent: FakeAgent, { taskId, epoch }: HeldTask, now: number) {
    const task = taskById(taskId);
    checkRole(agent, task.kind);
    if (task.state === "canceled") refuse("claim-lost", "the task was canceled");
    if (task.state === "failed" && task.epoch === epoch) {
      const spent = spentBudget(task.budget, now);
      if (spent !== undefined) refuse("budget-spent", budgetFailure(task.kind, spent).reason);
    }
    const { claim } = task;
    if (task.state !== "claimed" || claim === undefined || claim.agent !== agent.id) {
      return refuse("claim-lost", "this machine key does not hold the task");
    }
    if (claim.epoch !== epoch) refuse("claim-lost", `epoch ${epoch} is not the current epoch`);
    if (deadlinePassed(task.budget, now)) {
      refuse("budget-spent", budgetFailure(task.kind, "the deadline passed").reason);
    }
    if (claim.until <= now) refuse("claim-lost", "the lease ran out");
    return { task, claim };
  }

  function lastAttempt(task: FakeTask, epoch: number) {
    const last = task.events.findLast(
      (entry) =>
        entry.epoch === epoch &&
        (entry.type === "attempt-started" || entry.type === "attempt-ended"),
    );
    if (last === undefined) return null;
    const attemptId = String(last.data?.attemptId);
    if (last.type === "attempt-started") return { attemptId };
    return { attemptId, outcome: last.data?.outcome as AttemptOutcome | "completed" };
  }

  function openAttempt(task: FakeTask, epoch: number): string | null {
    const last = lastAttempt(task, epoch);
    return last === null || last.outcome !== undefined ? null : last.attemptId;
  }

  function endAttemptRecord(
    task: FakeTask,
    held: { agent: string; epoch: number },
    data: { attemptId: string; outcome: string; cause?: string; sessions: string[] },
  ) {
    const { cause, ...rest } = data;
    event(task, "attempt-ended", {
      ...held,
      data: { ...rest, ...(cause === undefined ? {} : { cause }) },
    });
  }

  function failTask(task: FakeTask, failure: NonNullable<FakeTask["failure"]>) {
    const holder = task.claim ? { agent: task.claim.agent, epoch: task.claim.epoch } : {};
    task.state = "failed";
    delete task.claim;
    task.failure = failure;
    event(task, "failed", { ...holder, data: { ...failure } });
    notify();
  }

  function releaseClaim(
    task: FakeTask,
    claim: NonNullable<FakeTask["claim"]>,
    cause: "transient" | "paused",
    reason: string,
    logged: Record<string, string>,
  ) {
    const last = lastAttempt(task, claim.epoch);
    const held = { agent: claim.agent, epoch: claim.epoch };
    const paused = cause === "paused";
    if (last !== null && last.outcome === undefined) {
      endAttemptRecord(task, held, {
        attemptId: last.attemptId,
        outcome: paused ? "released" : "transient",
        cause: reason,
        sessions: [],
      });
    }
    const uncounted = paused && last !== null && (last.outcome ?? "released") === "released";
    task.state = "ready";
    delete task.claim;
    task.budget = {
      ...task.budget,
      counted: uncounted ? task.budget.counted - 1 : task.budget.counted,
      releasedAt: Date.now(),
    };
    event(task, "released", { ...held, data: logged });
    notify();
  }

  function scheduleExpiry(task: FakeTask, epoch: number, until: number) {
    const timer = setTimeout(
      () => {
        expiries.delete(timer);
        expireLease(task, epoch);
      },
      Math.max(until - Date.now(), 0),
    );
    expiries.add(timer);
  }

  function expireLease(task: FakeTask, epoch: number) {
    const now = Date.now();
    const { claim } = task;
    if (task.state !== "claimed" || claim === undefined) return;
    if (claim.epoch !== epoch || claim.until > now) return;
    const held = { agent: claim.agent, epoch };
    event(task, "lease-expired", { ...held, data: { until: claim.until } });
    const open = openAttempt(task, epoch);
    if (open !== null) {
      endAttemptRecord(task, held, {
        attemptId: open,
        outcome: "lost",
        cause: deadlinePassed(task.budget, now) ? "the deadline passed" : "lease expired",
        sessions: [],
      });
    }
    const spent = spentBudget(task.budget, now);
    if (spent !== undefined) {
      failTask(task, budgetFailure(task.kind, spent));
      return;
    }
    task.state = "ready";
    delete task.claim;
    task.budget = { ...task.budget, releasedAt: now };
    notify();
  }

  function heldAttempt(agent: FakeAgent, input: HeldTask & { attemptId: string }, now: number) {
    const held = hold(agent, input, now);
    if (openAttempt(held.task, held.claim.epoch) !== input.attemptId) {
      refuse("report-refused", `attempt ${input.attemptId} is not the open attempt`);
    }
    return held;
  }

  function completedBy(
    agent: FakeAgent,
    input: HeldTask & { storageId: string; sha256: string },
  ): boolean {
    const task = taskById(input.taskId);
    checkRole(agent, task.kind);
    const { result } = task;
    if (
      task.state !== "completed" ||
      result === undefined ||
      result.epoch !== input.epoch ||
      result.report !== input.storageId ||
      result.sha256 !== input.sha256
    ) {
      return false;
    }
    return task.events.findLast((entry) => entry.type === "completed")?.agent === agent.id;
  }

  function checkReport(
    task: FakeTask,
    input: { attemptId: string; storageId: string; sha256: string; summary: CompletionSummary },
  ) {
    const file = reports.get(input.storageId);
    if (file === undefined) return refuse("report-refused", "no stored file has this storage id");
    if (file.byteLength > MAX_REPORT_BYTES) {
      refuse("report-refused", `the report is ${file.byteLength} bytes, over ${MAX_REPORT_BYTES}`);
    }
    if (sha256Hex(file) !== input.sha256) {
      refuse("report-refused", "the sha256 does not match the stored file");
    }
    let json: unknown;
    try {
      json = JSON.parse(new TextDecoder().decode(file));
    } catch {
      refuse("report-refused", "the report is not JSON");
    }
    const contract = task.kind === "review" ? reviewReport : walkthroughReport;
    const parsed = contract.safeParse(json);
    if (!parsed.success) {
      return refuse(
        "report-refused",
        `the report does not satisfy the ${task.kind === "review" ? "review" : "walkthrough"} report contract`,
      );
    }
    const report = parsed.data;
    if (!bindingMatches(report.binding, task, input.attemptId)) {
      refuse("report-refused", "the report is bound to another task, attempt or PR snapshot");
    }
    const review = "verdict" in report ? reviewSummaryOf(report) : undefined;
    if (!summaryMatches(input.summary, review)) {
      refuse("report-refused", "the summary does not match the report");
    }
    return review;
  }

  function guarded<T>(name: FakeCall, input: unknown, call: () => T): Promise<T> {
    log.push({ name, input });
    const fault = faults.get(name);
    if (fault) {
      fault.times -= 1;
      if (fault.times <= 0) faults.delete(name);
    }
    return (async () => {
      if (fault?.fault === "unreachable") throw new ConnectionLost(name);
      const answer = await call();
      if (fault?.fault === "drop-answer") throw new ConnectionLost(name);
      return answer;
    })();
  }

  function client(machineKey: string): BoardClient {
    return {
      whoami: () =>
        guarded("whoami", {}, () => {
          const agent = access(machineKey);
          return { machine: agent.machine, role: agent.role };
        }),
      watchClaimable(onTask, onError) {
        let last: string | null | undefined;
        const watcher = () => {
          let next: string | null;
          try {
            const agent = access(machineKey);
            const kind = taskKindOf(agent.role);
            next =
              [...tasks.values()].find((task) => task.kind === kind && task.state === "ready")
                ?.id ?? null;
          } catch (error) {
            onError(error);
            return;
          }
          if (next === last) return;
          last = next;
          onTask(next);
        };
        watchers.add(watcher);
        queueMicrotask(watcher);
        return () => {
          watchers.delete(watcher);
        };
      },
      claim: (input) =>
        guarded("claim", input, (): ClaimAnswer => {
          const now = Date.now();
          const agent = access(machineKey);
          agent.seenAt = now;
          const task = taskById(input.taskId);
          checkRole(agent, task.kind);
          checkBounds(input.deadlineMs, DEADLINE_BOUNDS);
          checkBounds(input.leaseMs, LEASE_BOUNDS);
          if (task.state === "claimed") return { status: "already-claimed" };
          if (task.state !== "ready") return { status: "not-claimable", state: task.state };
          const spent = spentBudget(task.budget, now);
          if (spent !== undefined) {
            failTask(task, budgetFailure(task.kind, spent));
            return { status: "not-claimable", state: "failed" };
          }
          const epoch = task.epoch + 1;
          const { releasedAt, ...kept } = task.budget;
          const budget: ExecutionBudget = {
            ...kept,
            deadlineMs: task.budget.deadlineMs ?? input.deadlineMs,
            startedAt: task.budget.startedAt ?? now,
            releasedMs: task.budget.releasedMs + (releasedAt === undefined ? 0 : now - releasedAt),
          };
          const until = leaseUntil(budget, now, input.leaseMs);
          Object.assign(task, { state: "claimed", claim: { agent: agent.id, until, epoch } });
          task.epoch = epoch;
          task.budget = budget;
          event(task, "claimed", { agent: agent.id, epoch, data: { until } });
          scheduleExpiry(task, epoch, until);
          notify();
          return {
            status: "claimed",
            epoch,
            until,
            request: structuredClone(task.request),
            budget: { ...budget },
            attempts: task.attempts,
          };
        }),
      startAttempt: (input) =>
        guarded("startAttempt", input, () => {
          const now = Date.now();
          const agent = access(machineKey);
          const { task, claim } = hold(agent, input, now);
          if (!attemptLeft(task.budget)) {
            refuse("budget-spent", budgetFailure(task.kind, "no attempt left").reason);
          }
          const n = task.attempts + 1;
          const attemptId = `${task.kind}-${task.id}-e${claim.epoch}-a${n}`;
          task.attempts = n;
          task.budget = { ...task.budget, counted: task.budget.counted + 1 };
          event(task, "attempt-started", {
            agent: agent.id,
            epoch: claim.epoch,
            data: { attemptId, n },
          });
          return { attemptId, n, budget: { ...task.budget } };
        }),
      endAttempt: (input) =>
        guarded("endAttempt", input, () => {
          const now = Date.now();
          const agent = access(machineKey);
          const { task, claim } = hold(agent, input, now);
          if (openAttempt(task, claim.epoch) !== input.attemptId) {
            throw new Error(`Attempt ${input.attemptId} is not open.`);
          }
          const { attemptId, outcome, cause, sessions } = input;
          endAttemptRecord(
            task,
            { agent: agent.id, epoch: claim.epoch },
            { attemptId, outcome, sessions, ...(cause === undefined ? {} : { cause }) },
          );
          if (outcome === "transient" && !attemptLeft(task.budget)) {
            failTask(task, budgetFailure(task.kind, "no attempt left"));
          }
        }),
      renew: (input) =>
        guarded("renew", input, () => {
          const now = Date.now();
          const { task, claim } = hold(access(machineKey), input, now);
          checkBounds(input.leaseMs, LEASE_BOUNDS);
          const until = leaseUntil(task.budget, now, input.leaseMs);
          task.claim = { ...claim, until };
          scheduleExpiry(task, claim.epoch, until);
          return { until };
        }),
      release: (input) =>
        guarded("release", input, () => {
          const { task, claim } = hold(access(machineKey), input, Date.now());
          releaseClaim(task, claim, input.cause, input.reason, {
            cause: input.cause,
            reason: input.reason,
          });
        }),
      fail: (input) =>
        guarded("fail", input, () => {
          const agent = access(machineKey);
          const { task, claim } = hold(agent, input, Date.now());
          const open = openAttempt(task, claim.epoch);
          if (open !== null) {
            endAttemptRecord(
              task,
              { agent: agent.id, epoch: claim.epoch },
              { attemptId: open, outcome: "failed", cause: input.reason, sessions: [] },
            );
          }
          failTask(
            task,
            input.marker === undefined
              ? { reason: input.reason }
              : { reason: input.reason, marker: input.marker },
          );
        }),
      uploadReport: ({ body, ...held }) =>
        guarded("uploadReport", held, () => {
          hold(access(machineKey), held, Date.now());
          sequence += 1;
          const storageId = `storage_${sequence}`;
          reports.set(storageId, new Uint8Array(body));
          return storageId;
        }),
      complete: (input) =>
        guarded("complete", input, () => {
          const agent = access(machineKey);
          if (completedBy(agent, input)) return;
          const { task, claim } = heldAttempt(agent, input, Date.now());
          const review = checkReport(task, input);
          agent.seenAt = Date.now();
          const held = { agent: agent.id, epoch: claim.epoch };
          task.state = "completed";
          delete task.claim;
          task.result = {
            report: input.storageId,
            sha256: input.sha256,
            attempt: input.attemptId,
            epoch: claim.epoch,
            ...(review === undefined ? {} : { review }),
          };
          const sessions = sessionsOf(reports.get(input.storageId));
          endAttemptRecord(task, held, {
            attemptId: input.attemptId,
            outcome: "completed",
            sessions,
          });
          event(task, "completed", {
            ...held,
            data: { attemptId: input.attemptId, report: input.storageId, sha256: input.sha256 },
          });
          notify();
        }),
      repositoryAccess: (input) =>
        guarded("repositoryAccess", input, () => {
          const { task } = hold(access(machineKey), input, Date.now());
          if (grant === null) {
            return refuse("repository-refused", "the fake grants no repository access");
          }
          return grant(task);
        }),
      previousReview: (input) =>
        guarded("previousReview", input, () => {
          const agent = access(machineKey);
          if (agent.role !== "reviewer") {
            refuse("role-refused", `the ${agent.role} role gets no Previous review`);
          }
          const { task } = hold(agent, input, Date.now());
          return previousReviews.get(task.id) ?? null;
        }),
      close: async () => {},
    };
  }

  return {
    machineKey(machine, role) {
      const key = `agm_${randomBytes(32).toString("base64url")}`;
      sequence += 1;
      agents.set(key, { id: `agent_${sequence}`, machine, role, status: "active" });
      return key;
    },
    revoke(machineKey) {
      const agent = agents.get(machineKey);
      if (agent === undefined) throw new Error("No such machine key.");
      agent.status = "revoked";
      for (const task of tasks.values()) {
        if (task.state === "claimed" && task.claim?.agent === agent.id) {
          const reason = "machine key revoked";
          releaseClaim(task, task.claim, "paused", reason, { cause: reason });
        }
      }
      notify();
    },
    client,
    admit(kind, request = pullRequestTaskRequest({ kind })) {
      sequence += 1;
      const id = `task_${sequence}`;
      tasks.set(id, {
        id,
        kind,
        request,
        state: "ready",
        epoch: 0,
        attempts: 0,
        budget: { counted: 0, maxAttempts: 3, releasedMs: 0 },
        events: [{ type: "created", at: Date.now(), data: { key: request.requestId } }],
      });
      notify();
      return id;
    },
    cancel(taskId) {
      const task = taskById(taskId);
      const holder = task.claim ? { agent: task.claim.agent, epoch: task.claim.epoch } : {};
      task.state = "canceled";
      delete task.claim;
      event(task, "canceled", { ...holder, data: { reason: "canceled by the test" } });
      notify();
    },
    task: (taskId) => taskById(taskId),
    events: (taskId) => taskById(taskId).events,
    report: (storageId) => reports.get(storageId),
    calls: (name) => (name === undefined ? log : log.filter((call) => call.name === name)),
    fault(name, fault, times = 1) {
      faults.set(name, { fault, times });
    },
    grantRepositoryAccess(answer) {
      grant = answer;
    },
    setPreviousReview(taskId, review) {
      previousReviews.set(taskId, review);
    },
    close() {
      for (const timer of expiries) clearTimeout(timer);
      expiries.clear();
      watchers.clear();
    },
  };
}

function sessionsOf(file: Uint8Array | undefined): string[] {
  if (file === undefined) return [];
  const parsed = JSON.parse(new TextDecoder().decode(file)) as { sessions?: unknown };
  return Array.isArray(parsed.sessions) ? parsed.sessions.map(String) : [];
}

function bindingMatches(binding: ReportBinding, task: FakeTask, attemptId: string): boolean {
  return sameBinding(binding, { ...taskBinding(task.id, task.request), attemptId });
}

function reviewSummaryOf(report: ReviewReport) {
  const counts = new Map<string, number>();
  for (const { severity } of report.findings) {
    counts.set(severity, (counts.get(severity) ?? 0) + 1);
  }
  return {
    verdict: report.verdict,
    confidence: report.confidence.score,
    findings: Array.from(counts, ([severity, count]) => ({ severity, count })),
  };
}

function summaryMatches(
  summary: CompletionSummary,
  review: ReturnType<typeof reviewSummaryOf> | undefined,
): boolean {
  if (summary.kind === "explain" || review === undefined) {
    return summary.kind === "explain" && review === undefined;
  }
  const given = summary.findings.filter(({ count }) => count !== 0);
  return (
    summary.verdict === review.verdict &&
    summary.confidence === review.confidence &&
    given.length === review.findings.length &&
    review.findings.every(({ severity, count }) =>
      given.some((entry) => entry.severity === severity && entry.count === count),
    )
  );
}
