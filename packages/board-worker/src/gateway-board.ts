import { type Board, board } from "@vercel/board";

/**
 * A worker's handle on Board through a Board gateway at `url`, authenticated with `key`, the one
 * secret the worker holds; the gateway fixes the worker's profile and narrows it to its channel.
 * Side effect: sets this process's `BOARD_URL` and `BOARD_TOKEN` and clears `BOARD_PROFILE` (a
 * named exception in CODING_STANDARDS.md › Credentials). An empty key fails closed.
 *
 * `@vercel/board` reaches a board at a URL only through `BOARD_URL` and `BOARD_TOKEN` (its HTTP
 * backend takes no URL or credential of ours), so the key is handed to it there, in this process
 * only: child processes must not inherit `BOARD_*`. A rotated key applies at restart.
 */
export function gatewayBoard({ url, key }: { url: string; key: string }): Board {
  if (!key) throw new Error("Board gateway key is empty.");
  process.env.BOARD_URL = url;
  process.env.BOARD_TOKEN = key;
  delete process.env.BOARD_PROFILE;
  return board();
}
