import { type EarlierFinding, readPreviousReview } from "@access-guild/contracts/review-report";
import type { Infer } from "convex/values";
import type { Doc, Id } from "../../convex/_generated/dataModel.js";
import type { DatabaseReader } from "../../convex/_generated/server.js";
import type { AgentIdentity } from "../agents/agent-access.ts";
import type { previousReview, previousReviewSource as reportSource } from "../schema/board.ts";
import type { BoardRead } from "./board-mutation.ts";
import { holdTask, taskById } from "./held-task.ts";
import { refuse } from "./refusal.ts";
import { sha256Hex } from "./report-check.ts";
import { subjectTasks } from "./task-admission.ts";

export type PreviousReviewReference = NonNullable<Doc<"tasks">["previousReview"]>;

export type PreviousReviewSource = Infer<typeof reportSource>;

export type PreviousReview = Infer<typeof previousReview>;

type Finding = PreviousReview["findings"][number];

export async function choosePreviousReview(
  db: DatabaseReader,
  subjectKey: string,
): Promise<PreviousReviewReference | undefined> {
  let latest: { reference: PreviousReviewReference; publishedAt: number } | undefined;
  for (const task of await subjectTasks(db, "review", subjectKey)) {
    if (task.publication?.status !== "published" || task.result === undefined) continue;
    const publishedAt = await publicationTime(db, task._id, task.result.epoch);
    if (latest !== undefined && publishedAt <= latest.publishedAt) continue;
    latest = { reference: { task: task._id, sha256: task.result.sha256 }, publishedAt };
  }
  return latest?.reference;
}

async function publicationTime(
  db: DatabaseReader,
  taskId: Id<"tasks">,
  epoch: number,
): Promise<number> {
  const rows = await db
    .query("publications")
    .withIndex("by_task_epoch_attempt", (q) => q.eq("task", taskId).eq("epoch", epoch))
    .collect();
  const published = rows.find((row) => row.status === "published");
  if (published === undefined) throw new Error(`Task ${taskId} has no published delivery.`);
  return published.endedAt ?? published.at;
}

export async function previousReviewSource(
  db: DatabaseReader,
  taskId: Id<"tasks">,
): Promise<PreviousReviewSource | null> {
  const reference = (await taskById(db, taskId)).previousReview;
  if (reference === undefined) return null;
  const previous = await taskById(db, reference.task);
  const delivered = previous.publication?.delivered;
  if (previous.result?.sha256 !== reference.sha256) {
    throw new Error(`The Previous review ${reference.task} no longer has the referenced report.`);
  }
  if (delivered === undefined || !("review" in delivered)) {
    throw new Error(`The Previous review ${reference.task} has no published review.`);
  }
  return { report: previous.result.report, sha256: reference.sha256, url: delivered.review.url };
}

export async function heldPreviousReviewSource(
  board: BoardRead,
  agent: AgentIdentity,
  input: { taskId: Id<"tasks">; epoch: number },
): Promise<PreviousReviewSource | null> {
  if (agent.role !== "reviewer")
    refuse("role-refused", `the ${agent.role} role gets no Previous review`);
  const task = await holdTask(board, agent, input);
  return previousReviewSource(board.db, task._id);
}

export async function loadPreviousReview(
  source: PreviousReviewSource | null,
  read: (report: Id<"_storage">) => Promise<Blob | null>,
): Promise<PreviousReview | null> {
  if (source === null) return null;
  const file = await read(source.report);
  if (file === null) throw new Error("The Previous review's report file could not be read.");
  const bytes = new Uint8Array(await file.arrayBuffer());
  if ((await sha256Hex(bytes)) !== source.sha256) {
    throw new Error("The Previous review's report file does not match its recorded sha256.");
  }
  const previous = readPreviousReview(JSON.parse(new TextDecoder().decode(bytes)));
  if (previous === null) return null;
  return {
    headSha: previous.headSha,
    url: source.url,
    findings: previous.findings.map(boardFinding),
  };
}

function boardFinding({ location, ...finding }: EarlierFinding): Finding {
  if (location === undefined) return finding;
  const { path, line, endLine } = location;
  return {
    ...finding,
    location: {
      path,
      ...(line === undefined ? {} : { line }),
      ...(endLine === undefined ? {} : { endLine }),
    },
  };
}
