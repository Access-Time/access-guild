import { type Board, board } from "@vercel/board";

export function gatewayBoard({ url, key }: { url: string; key: string }): Board {
  if (!key) throw new Error("Board gateway key is empty.");
  process.env.BOARD_URL = url;
  process.env.BOARD_TOKEN = key;
  delete process.env.BOARD_PROFILE;
  return board();
}

export interface RenewingGatewayBoard {
  board: Board;
  ready(): Promise<void>;
  stop(): void;
}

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
