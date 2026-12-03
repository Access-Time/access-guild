/**
 * Read-only Board views of the review channel for operator debugging (`pnpm factory board`).
 * Each view maps to one Board CLI command; nothing here posts, labels, claims or grants.
 */

/**
 * Board CLI 0.54.0 reads a `tasks` channel argument that is close to one of its own
 * subcommands (`review` ~ `renew`) as a mistyped subcommand when it lists no task there. So
 * `tasks` lists every open task as JSON, a page of `TASK_PAGE_SIZE` (Board's maximum) at a time,
 * and the review channel is selected here.
 */
export const TASK_PAGE_SIZE = 500;
/** Pages `openTasks` reads at most: past this many open tasks, the list says it is cut short. */
export const TASK_PAGE_MAX = 20;
/** Room for the largest page of task JSON the Board CLI prints (the default is 1 MiB). */
export const BOARD_OUTPUT_MAX_BYTES = 64 * 1024 * 1024;

const VIEWS = {
  tasks: () => ["tasks", "--json", "--limit", String(TASK_PAGE_SIZE)],
  read: (channel: string) => ["read", channel],
  tail: (channel: string) => ["tail", channel],
  whoami: () => ["whoami"],
} as const;

export type BoardView = keyof typeof VIEWS;

export const BOARD_VIEWS = Object.keys(VIEWS) as BoardView[];

function isBoardView(view: string): view is BoardView {
  return Object.hasOwn(VIEWS, view);
}

export interface BoardViewCommand {
  view: BoardView;
  /** Arguments for the Board CLI. */
  args: string[];
  /** Whether the CLI's output is task JSON pages that `openTasks` reads for `selectTasks`. */
  selectsTasks: boolean;
}

/** The Board CLI command for one view; `tasks` when no view is given. */
export function boardViewCommand(options: {
  view?: string;
  channel: string;
  team?: string;
  json?: boolean;
}): BoardViewCommand {
  const view = options.view ?? "tasks";
  if (!isBoardView(view)) {
    throw new Error(`Board view is ${BOARD_VIEWS.join(", ").replace(/, (?=[^,]*$)/, " or ")}.`);
  }
  const selectsTasks = view === "tasks";
  return {
    view,
    args: [
      ...VIEWS[view](options.channel),
      ...(options.team ? ["--scope", options.team] : []),
      ...(options.json && !selectsTasks ? ["--json"] : []),
    ],
    selectsTasks,
  };
}

export interface TaskSummary {
  message: {
    id: string;
    channel: string;
    text: string;
    labels?: Record<string, string>;
    task?: { state?: string; claim?: { until?: string } | null } | null;
  };
}

export interface OpenTasks {
  tasks: TaskSummary[];
  /** False when `TASK_PAGE_MAX` full pages were read: Board may have more. */
  complete: boolean;
}

/**
 * Every open task on the board, read page by page from `board tasks --json` output. `page` runs
 * the CLI after the cursor it is given (none for the first page). A page shorter than
 * `TASK_PAGE_SIZE` is the last; Board's cursor is the last task listed.
 */
export function openTasks(page: (after: string | undefined) => string): OpenTasks {
  const tasks: TaskSummary[] = [];
  let after: string | undefined;
  for (let read = 0; read < TASK_PAGE_MAX; read++) {
    const listed = JSON.parse(page(after)) as { tasks: TaskSummary[]; cursor?: string | null };
    tasks.push(...listed.tasks);
    if (listed.tasks.length < TASK_PAGE_SIZE || !listed.cursor) return { tasks, complete: true };
    after = listed.cursor;
  }
  return { tasks, complete: false };
}

/**
 * The open tasks of one channel: the JSON with `json`, else one line per task (id, state, lease
 * end while claimed, title, labels). A list cut short says so and never claims the channel has no open task.
 */
export function selectTasks(open: OpenTasks, channel: string, json = false): string {
  const tasks = open.tasks.filter((summary) => summary.message.channel === channel);
  if (json) return JSON.stringify({ tasks, complete: open.complete }, null, 2);
  const cutShort = open.complete
    ? []
    : [`(cut short: read the first ${open.tasks.length} open tasks on the board; more may exist)`];
  if (tasks.length === 0) {
    return open.complete
      ? `no open tasks in ${channel}`
      : `no open tasks in ${channel} among the first ${open.tasks.length} on the board; more may exist`;
  }
  return [
    ...tasks.map(({ message }) => {
      const until = message.task?.claim?.until;
      const labels = Object.entries(message.labels ?? {})
        .filter(([key]) => !key.startsWith("board."))
        .map(([key, value]) => `${key}=${value}`)
        .join(" ");
      return [
        `#${message.id}`,
        (message.task?.state ?? "?").padEnd(9),
        ...(until ? [`until ${until}`] : []),
        message.text.split("\n")[0] ?? "",
        labels,
      ].join("  ");
    }),
    ...cutShort,
  ].join("\n");
}

/**
 * Whether `board whoami --json` output lets you read a channel. Board decides a channel by its
 * most specific pattern: the channel itself, then the longest `prefix/` it starts with, then `*`.
 */
export function canReadChannel(whoami: string, channel: string): boolean {
  const can = (JSON.parse(whoami) as { can?: Record<string, string[] | string> }).can ?? {};
  const pattern =
    channel in can
      ? channel
      : (Object.keys(can)
          .filter((key) => key.endsWith("/") && channel.startsWith(key))
          .sort((a, b) => b.length - a.length)[0] ?? ("*" in can ? "*" : undefined));
  const perms = pattern === undefined ? [] : can[pattern];
  return (
    perms === "all" || (Array.isArray(perms) && (perms.includes("read") || perms.includes("all")))
  );
}
