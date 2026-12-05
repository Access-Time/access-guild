import {
  PULL_REQUEST_TASK_KINDS,
  SUPERSEDED_BY_LABEL,
} from "@access-guild/contracts/pull-request-task";
import { type Board, BoardError, type MessageView } from "@vercel/board";

export type SupersessionBoard = Pick<Board, "label"> & {
  tasks: Pick<Board["tasks"], "list" | "cancel">;
};

export interface PullRequestTasks {
  channel: string;
  repository: string;
  pr: number;
  producerActor: string;
}

const PAGE = 50;
const MAX_PAGES = 10;
export const MAX_PULL_REQUEST_TASKS = PAGE * MAX_PAGES;
const FINISHED = new Set(["completed", "canceled"]);

export class PullRequestTasksTruncated extends Error {
  constructor() {
    super(
      `more than ${MAX_PULL_REQUEST_TASKS} review and explain tasks on Board for the PR; only the oldest ${MAX_PULL_REQUEST_TASKS} are read, so newer work cannot be superseded`,
    );
    this.name = "PullRequestTasksTruncated";
  }
}

const KINDS: ReadonlySet<string> = new Set(PULL_REQUEST_TASK_KINDS);

export async function pullRequestTasksOf(board: SupersessionBoard, of: PullRequestTasks) {
  const found: MessageView[] = [];
  let after: string | undefined;
  const page = (limit: number) =>
    board.tasks.list({
      channel: of.channel,
      state: "all",
      label: { repository: of.repository, pr: String(of.pr) },
      limit,
      ...(after === undefined ? {} : { after }),
    });
  for (let read = 0; ; read++) {
    if (read === MAX_PAGES) {
      if ((await page(1)).tasks.length > 0) throw new PullRequestTasksTruncated();
      break;
    }
    const { tasks, cursor } = await page(PAGE);
    found.push(...tasks.map((task) => task.message));
    if (tasks.length < PAGE) break;
    after = cursor;
  }
  return found.filter(
    (task) => task.task?.by === of.producerActor && KINDS.has(task.labels?.kind ?? ""),
  );
}

export function isBridgeTask(
  root: MessageView,
  channel: string,
  producer: string,
  kind: string,
): boolean {
  return (
    !!root.task &&
    root.re === null &&
    root.channel === channel &&
    root.labels.kind === kind &&
    root.from === null &&
    root.task.by === producer
  );
}

export function obsoleteTasks(tasks: readonly MessageView[], head: string): MessageView[] {
  return tasks.filter(
    (task) =>
      task.labels?.head !== undefined &&
      task.labels.head !== head &&
      (task.labels[SUPERSEDED_BY_LABEL] === undefined || !FINISHED.has(task.task?.state ?? "")),
  );
}

async function supersede(board: SupersessionBoard, task: MessageView, head: string) {
  if (!FINISHED.has(task.task?.state ?? "")) {
    await board.tasks.cancel(task.id, `superseded by head ${head}`).catch((error: unknown) => {
      if (!(error instanceof BoardError && error.code === "task_finished")) throw error;
    });
  }
  if (task.labels?.[SUPERSEDED_BY_LABEL] === undefined) {
    await board
      .label(task.id, {
        set: { [SUPERSEDED_BY_LABEL]: head },
        if: { [SUPERSEDED_BY_LABEL]: null },
      })
      .catch((error: unknown) => {
        if (!(error instanceof BoardError && error.code === "label_conflict")) throw error;
      });
  }
}

export async function supersedeObsoleteTasks(
  board: SupersessionBoard,
  of: PullRequestTasks,
  currentHead: () => Promise<string | null>,
  alsoConsider: readonly MessageView[] = [],
  listed?: readonly MessageView[],
): Promise<{ head: string | null; superseded: string[] }> {
  const tasks = listed ? [...listed] : await pullRequestTasksOf(board, of);
  for (const created of alsoConsider) {
    if (!tasks.some((task) => task.id === created.id)) tasks.push(created);
  }
  const head = await currentHead();
  if (head === null) return { head, superseded: [] };
  const obsolete = obsoleteTasks(tasks, head);
  await Promise.all(obsolete.map((task) => supersede(board, task, head)));
  return { head, superseded: obsolete.map((task) => task.id) };
}
