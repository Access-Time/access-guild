export const WORKSPACE_SWEEP_INTERVAL_MS = 24 * 60 * 60 * 1000;

export type WorkspaceSweep = (signal: AbortSignal) => Promise<string>;

export interface WorkspaceSweeps {
  stop(): Promise<void>;
}

export interface WorkspaceSweepOptions {
  intervalMs?: number;
  log?: (line: string) => void;
}

export function startWorkspaceSweeps(
  sweep: WorkspaceSweep,
  options: WorkspaceSweepOptions = {},
): WorkspaceSweeps {
  const log = options.log ?? ((line: string) => console.log(`[workspace] ${line}`));
  const abort = new AbortController();
  let running: Promise<void> | null = null;

  const run = () => {
    if (running || abort.signal.aborted) return;
    running = new Promise<string>((resolve) => resolve(sweep(abort.signal)))
      .then(
        (summary) => log(`workspace sweep: ${summary}`),
        (error: unknown) => {
          if (abort.signal.aborted) return;
          log(`workspace sweep failed: ${error instanceof Error ? error.message : String(error)}`);
        },
      )
      .finally(() => {
        running = null;
      });
  };

  run();
  const timer = setInterval(run, options.intervalMs ?? WORKSPACE_SWEEP_INTERVAL_MS);
  timer.unref();

  return {
    async stop() {
      clearInterval(timer);
      abort.abort();
      await running;
    },
  };
}
