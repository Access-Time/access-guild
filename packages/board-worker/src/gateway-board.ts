import { type Board, board } from "@vercel/board";

/**
 * A worker's handle on Board through a Board gateway at `url`, authenticated with `key`, the one
 * secret the worker holds; the gateway fixes the worker's profile and narrows it to its channel.
 * Side effect: sets this process's `BOARD_URL` and `BOARD_TOKEN` and clears `BOARD_PROFILE` (a
 * named exception in CODING_STANDARDS.md › Credentials). An empty key fails closed.
 *
 * `@vercel/board` reaches a board at a URL only through `BOARD_URL` and `BOARD_TOKEN` (its HTTP
 * backend takes no URL or credential of ours), so the key is handed to it there, in this process
 * only: child processes must not inherit `BOARD_*` (git children strip it, see
 * `packages/repository-snapshot/src/git.ts`). A rotated key applies at restart. Remove this
 * exception when `@vercel/board` lets a handle take a URL and token directly.
 */
export function gatewayBoard({ url, key }: { url: string; key: string }): Board {
  if (!key) throw new Error("Board gateway key is empty.");
  process.env.BOARD_URL = url;
  process.env.BOARD_TOKEN = key;
  delete process.env.BOARD_PROFILE;
  return board();
}

/** A Board gateway handle whose bearer is a session token the worker renews. */
export interface RenewingGatewayBoard {
  board: Board;
  /** Resolves once the first token is in place; rejects with why none could be had. */
  ready(): Promise<void>;
  /** Stops renewing. */
  stop(): void;
}

/**
 * A handle on Board through a Board gateway at `url` whose bearer is a short-lived session token
 * from `token()`, the worker's own source that renews it before it expires. Side effect, as for
 * `gatewayBoard`: sets this process's `BOARD_URL` and, once `ready()`, `BOARD_TOKEN` to the current
 * token, and clears `BOARD_PROFILE`. `@vercel/board` reads a JWT's `exp` and reads `BOARD_TOKEN`
 * again a minute before it, so the handle keeps working as long as a check every `everyMs` puts a
 * fresh token there first. A failed renewal is reported to `onError` and tried again at the next
 * check; the token in place keeps working until it expires.
 */
export function renewingGatewayBoard(options: {
  url: string;
  token: () => Promise<string>;
  onError?: (error: unknown) => void;
  everyMs?: number;
}): RenewingGatewayBoard {
  process.env.BOARD_URL = options.url;
  delete process.env.BOARD_TOKEN;
  delete process.env.BOARD_PROFILE;
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;
  const renew = async () => {
    const token = await options.token();
    if (!token) throw new Error("Board gateway session token is empty.");
    process.env.BOARD_TOKEN = token;
  };
  return {
    board: board(),
    async ready() {
      await renew();
      if (stopped || timer) return;
      timer = setInterval(() => {
        renew().catch((error: unknown) => options.onError?.(error));
      }, options.everyMs ?? 60_000);
      timer.unref();
    },
    stop() {
      stopped = true;
      clearInterval(timer);
    },
  };
}
