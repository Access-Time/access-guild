import { SUPERSEDED_BY_LABEL } from "@access-guild/contracts/review-task";
import { type Board, BoardError, type MessageView } from "@vercel/board";

/** The Board operations supersession uses, on the bridge producer's own handle. */
export type SupersessionBoard = Pick<Board, "label"> & {
  tasks: Pick<Board["tasks"], "list" | "cancel">;
};

export interface PullRequestTasks {
  channel: string;
  /** `owner/name` as the bridge labels its review tasks. */
  repository: string;
  pr: number;
  /** Actor that made the bridge's review tasks; others' tasks are never touched. */
  producerActor: string;
}

const PAGE = 50;
const MAX_PAGES = 10;
/** Task states nothing more happens in; a superseded one is only labelled. */
const FINISHED = new Set(["completed", "canceled"]);

/** Every review task the bridge made for one PR, in any state. */
export async function reviewTasksOf(board: SupersessionBoard, of: PullRequestTasks) {
  const found: MessageView[] = [];
  let after: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const { tasks, cursor } = await board.tasks.list({
      channel: of.channel,
      state: "all",
      label: { kind: "review", repository: of.repository, pr: String(of.pr) },
      limit: PAGE,
      ...(after === undefined ? {} : { after }),
    });
    found.push(...tasks.map((task) => task.message));
    if (tasks.length < PAGE) break;
    after = cursor;
  }
  return found.filter((task) => task.task?.by === of.producerActor);
}

/**
 * The tasks a supersession pass for `head` would still act on: tasks for another head that are
 * not yet labelled superseded, or labelled but still unfinished.
 */
export function obsoleteTasks(tasks: readonly MessageView[], head: string): MessageView[] {
  return tasks.filter(
    (task) =>
      task.labels?.head !== undefined &&
      task.labels.head !== head &&
      (task.labels[SUPERSEDED_BY_LABEL] === undefined || !FINISHED.has(task.task?.state ?? "")),
  );
}

/**
 * Cancels an obsolete task so its claim ends and it can never be reopened, and labels it with
 * the head that replaced it. Its thread, replies and any result stay as they are. Both writes
 * tolerate a concurrent delivery or worker having finished the task first.
 */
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

/**
 * Records that the PR's review tasks for other heads are obsolete. The current head is read
 * only after the tasks are listed, so a task is superseded only for a head that was no longer
 * current after the task existed: a delivery that read an older head can never supersede newer
 * work, however late it arrives. `alsoConsider` covers a task just created that a trailing list
 * may not show yet. Returns the head treated as current and the tasks superseded now.
 */
export async function supersedeObsoleteTasks(
  board: SupersessionBoard,
  of: PullRequestTasks,
  currentHead: () => Promise<string | null>,
  alsoConsider?: MessageView,
): Promise<{ head: string | null; superseded: string[] }> {
  const tasks = await reviewTasksOf(board, of);
  if (alsoConsider && !tasks.some((task) => task.id === alsoConsider.id)) tasks.push(alsoConsider);
  const head = await currentHead();
  if (head === null) return { head, superseded: [] };
  const obsolete = obsoleteTasks(tasks, head);
  await Promise.all(obsolete.map((task) => supersede(board, task, head)));
  return { head, superseded: obsolete.map((task) => task.id) };
}
