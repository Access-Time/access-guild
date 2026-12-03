/**
 * Read-only Board views of the review channel for operator debugging (`pnpm factory board`).
 * Each view maps to one Board CLI command; nothing here posts, labels, claims or grants.
 */

/**
 * Board CLI 0.54.0 reads a `tasks` channel argument that is close to one of its own
 * subcommands (`review` ~ `renew`) as a mistyped subcommand. So `tasks` lists every open
 * task as JSON (`TASK_LIMIT`, Board's maximum) and the review channel is selected here.
 */
const TASK_LIMIT = "500";

const VIEWS = {
  tasks: () => ["tasks", "--json", "--limit", TASK_LIMIT],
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
  /** Whether the CLI's output is the task JSON that `selectTasks` narrows to the channel. */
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

interface TaskSummary {
  message: {
    id: string;
    channel: string;
    text: string;
    labels?: Record<string, string>;
    task?: { state?: string; claim?: { until?: string } | null } | null;
  };
}

/**
 * The tasks of one channel from `board tasks --json` output: the JSON itself with `json`,
 * else one line per task (id, state, lease end while claimed, title, labels).
 */
export function selectTasks(output: string, channel: string, json = false): string {
  const tasks = (JSON.parse(output) as { tasks: TaskSummary[] }).tasks.filter(
    (summary) => summary.message.channel === channel,
  );
  if (json) return JSON.stringify({ tasks }, null, 2);
  if (tasks.length === 0) return `no open tasks in ${channel}`;
  return tasks
    .map(({ message }) => {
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
    })
    .join("\n");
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
