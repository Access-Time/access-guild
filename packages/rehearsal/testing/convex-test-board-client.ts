import type { BoardClient } from "@access-guild/agent-worker/board-client";
import { type HubConnection, hubBoardClient } from "@access-guild/agent-worker/convex-board-client";
import type { HubTest } from "@access-guild/hub/testing/hub";
import type {
  FunctionArgs,
  FunctionReference,
  FunctionReturnType,
  FunctionType,
} from "convex/server";

const WATCH_INTERVAL_MS = 50;

type Call<Kind extends FunctionType> = <F extends FunctionReference<Kind>>(
  fn: F,
  args: FunctionArgs<F>,
) => Promise<FunctionReturnType<F>>;

export function convexTestBoardClient(t: HubTest, machineKey: string): BoardClient {
  const watches = new Set<() => void>();
  const query = t.query as Call<"query">;
  const connection: HubConnection = {
    query,
    mutation: t.mutation as Call<"mutation">,
    action: t.action as Call<"action">,
    watch(watched, args, onUpdate, onError) {
      let last: string | undefined;
      let watching = true;
      const stop = () => {
        watching = false;
        watches.delete(stop);
      };
      watches.add(stop);
      void (async () => {
        while (watching) {
          try {
            const result = await query(watched, args);
            const seen = JSON.stringify(result ?? null);
            if (watching && seen !== last) {
              last = seen;
              onUpdate(result);
            }
          } catch (error) {
            if (watching) onError(error);
          }
          await new Promise((resolve) => setTimeout(resolve, WATCH_INTERVAL_MS));
        }
      })();
      return stop;
    },
    upload: (_url, body) => t.run((ctx) => ctx.storage.store(new Blob([new Uint8Array(body)]))),
    close: async () => {
      for (const stop of [...watches]) stop();
    },
  };
  return hubBoardClient(connection, () => machineKey);
}
