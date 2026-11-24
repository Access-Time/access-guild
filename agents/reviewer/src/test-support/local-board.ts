import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import {
  formatReviewTaskText,
  REVIEW_REQUEST_SCHEMA,
  type ReviewRequest,
} from "@access-guild/contracts";
import { type Board, board } from "@vercel/board";
import { local } from "@vercel/board/backend-local";

/** The reviewer's principal on the local board, as a Vercel login would show on the hosted one. */
export const REVIEWER_PRINCIPAL = "vercel:user:reviewer";
const REVIEWER_TOKEN = "reviewer-board-token-for-tests";

/**
 * A local Board reached over real HTTP, as the reviewer reaches the hosted one. The reviewer is
 * its own authenticated principal; producers are the board's in-process handle, where each
 * profile is a distinct owner (`board:client:<profile>`), so trusted and untrusted producers are
 * different principals as the bridge project and any other caller are on the hosted board. It
 * proves the reviewer's lifecycle against real claim and lease semantics, never hosted behavior.
 */
export interface LocalBoard {
  /** The reviewer's handle, acting as its `reviewer` profile. */
  reviewer: Board;
  /** Another process of the same reviewer: same credential, same profile, its own claims. */
  reviewerProcess(): Board;
  /**
   * A reviewer process that can be killed: after `kill()` none of its requests reach Board, as
   * when its container dies mid-work. It never releases its claim; the lease must run out.
   * `killOn` kills it as it is about to send a matching request, which then never lands.
   */
  killableProcess(killOn?: (request: { method: string; path: string }) => boolean): Promise<{
    board: Board;
    kill(): void;
    killed(): boolean;
  }>;
  /** The trusted producer: stands in for the bridge's production principal. */
  bridge: Board;
  /** Another principal that may post and label in the review channel. */
  impostor: Board;
  /** Principal IDs of the producers above. */
  principals: { bridge: string; impostor: string };
  /** A secret the reviewer holds, to check nothing it writes carries it. */
  reviewerToken: string;
  /**
   * Intercepts the reviewer's requests at the HTTP boundary, before Board sees them: a fault
   * answers a Response of its own (Board unreachable, a 5xx) or runs something first (another
   * process taking the task over) and answers nothing to let the request through.
   */
  intercept(fault: Fault | null): void;
  close(): Promise<void>;
}

/** What `intercept` sees of a request: its method and its path under the board's API. */
export type Fault = (request: {
  method: string;
  path: string;
  /** Its query parameters. */
  query: URLSearchParams;
  /** Sends the request on to Board and answers its response, for a fault that changes it. */
  forward(): Promise<Response>;
}) => Response | undefined | Promise<Response | undefined>;

export async function startLocalBoard(): Promise<LocalBoard> {
  let team: Board | undefined;
  let origin = "";
  let fault: Fault | null = null;
  const fronts: Server[] = [];
  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const path = (req.url ?? "").replace(/^\/api\/board/, "").replace(/\?.*$/, "");
    const forward = () =>
      (team as Board).fetch(
        new Request(`${origin}${req.url}`, {
          method: req.method ?? "GET",
          headers: req.headers as Record<string, string>,
          ...(req.method === "GET" || req.method === "HEAD" ? {} : { body: Buffer.concat(chunks) }),
        }),
      );
    const query = new URL(req.url ?? "", origin).searchParams;
    const injected = await fault?.({ method: req.method ?? "GET", path, query, forward });
    const response = injected ?? (await forward());
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(Buffer.from(await response.arrayBuffer()));
  };
  const server: Server = createServer(handle);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const url = `${origin}/api/board`;
  team = board({
    backend: local({ memory: true }),
    url,
    basePath: "/api/board",
    authenticate: ({ credential }) =>
      credential === REVIEWER_TOKEN
        ? { id: REVIEWER_PRINCIPAL, kind: "person", handle: "reviewer-operator" }
        : null,
  });
  const saved = { BOARD_URL: process.env.BOARD_URL, BOARD_TOKEN: process.env.BOARD_TOKEN };
  process.env.BOARD_URL = url;
  process.env.BOARD_TOKEN = REVIEWER_TOKEN;
  return {
    reviewer: board().as("reviewer"),
    reviewerProcess: () => board().as("reviewer"),
    async killableProcess(killOn) {
      // Its own front to the same board, so its requests can be cut off without the others'.
      let dead = false;
      const front = createServer((req, res) => {
        const path = (req.url ?? "").replace(/^\/api\/board/, "").replace(/\?.*$/, "");
        if (!dead && killOn?.({ method: req.method ?? "GET", path })) dead = true;
        if (dead) {
          req.socket.destroy();
          return;
        }
        handle(req, res);
      });
      fronts.push(front);
      await new Promise<void>((resolve) => front.listen(0, "127.0.0.1", resolve));
      // The handle takes its board's URL from the environment when it is made.
      process.env.BOARD_URL = `http://127.0.0.1:${(front.address() as AddressInfo).port}/api/board`;
      const own = board().as("reviewer");
      process.env.BOARD_URL = url;
      return {
        board: own,
        kill: () => {
          dead = true;
        },
        killed: () => dead,
      };
    },
    bridge: team.as("github-bridge"),
    impostor: team.as("impostor"),
    principals: { bridge: "board:client:github-bridge", impostor: "board:client:impostor" },
    reviewerToken: REVIEWER_TOKEN,
    intercept(next) {
      fault = next;
    },
    async close() {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      for (const open of [server, ...fronts]) {
        open.closeAllConnections();
        await new Promise((resolve) => open.close(resolve));
      }
    },
  };
}

let sequence = 0;

/** A valid review request for a synthetic PR snapshot; each call is a new request. */
export function reviewRequest(overrides: { head?: string; number?: number } = {}): ReviewRequest {
  sequence += 1;
  const head = overrides.head ?? sequence.toString(16).padStart(40, "a");
  const number = overrides.number ?? sequence;
  return {
    schema: REVIEW_REQUEST_SCHEMA,
    requestId: `github:1:pr:${number}:head:${head}:automatic`,
    trigger: { kind: "automatic" },
    source: {
      kind: "github-webhook",
      event: "pull_request",
      action: "opened",
      deliveryId: `delivery-${sequence}`,
      installationId: 3,
      receivedAt: "2026-11-23T10:00:00.000Z",
    },
    repository: { id: 1, fullName: "acme/web", url: "https://github.com/acme/web" },
    pullRequest: {
      number,
      url: `https://github.com/acme/web/pull/${number}`,
      head: { sha: head, ref: "feature", repositoryFullName: "acme/web" },
      base: { sha: "b".repeat(40), ref: "main" },
      fromFork: false,
      checkoutRef: `refs/pull/${number}/head`,
    },
    requirements: [],
  };
}

/** Posts a review task the way the bridge admits one: labels, request block, kept off sync. */
export async function admitReviewTask(
  producer: Board,
  request: ReviewRequest = reviewRequest(),
  channel = "review",
): Promise<{ id: string; request: ReviewRequest }> {
  const { task } = await producer.tasks.create(channel, {
    text: formatReviewTaskText(request),
    labels: {
      kind: "review",
      repository: request.repository.fullName,
      pr: String(request.pullRequest.number),
      head: request.pullRequest.head.sha,
      trigger: request.trigger.kind,
    },
    id: request.requestId,
    noSync: true,
  });
  return { id: task.id, request };
}
