import type { AgentRole } from "@access-guild/contracts/agent-pairing";
import { EXPLAIN_TASK_KIND, REVIEW_TASK_KIND } from "@access-guild/contracts/pull-request-task";
import { type Board, BoardError } from "@vercel/board";
import { BridgeConfigError } from "./admission.ts";
import { type AgentAccessConfig, authenticateAgent } from "./agent-access.ts";

export const BOARD_GATEWAY_PREFIX = "/api/board-gateway";
export const BOARD_PATH_PARAM = "board-path";
const ROLE_WORK: Partial<Record<AgentRole, { profile: string; kind: string }>> = {
  reviewer: { profile: "reviewer", kind: REVIEW_TASK_KIND },
  explainer: { profile: "explainer", kind: EXPLAIN_TASK_KIND },
};
const CLAIM_WAIT_CAP_S = 25;
const FORWARDED_REQUEST_HEADERS = ["content-type", "x-board-filename"];
const RETURNED_RESPONSE_HEADERS = [
  "content-type",
  "content-disposition",
  "content-security-policy",
  "x-content-type-options",
  "retry-after",
];

export interface BoardGatewayConfig extends AgentAccessConfig {
  boardChannel: string;
}

export type BoardGatewayBoard = Pick<Board, "as">;

export interface BoardGatewayOptions {
  config: () => BoardGatewayConfig;
  board: BoardGatewayBoard;
  log?: (entry: Record<string, unknown>) => void;
  now?: () => number;
}

type Prepared = { body?: Uint8Array<ArrayBuffer> } | Refusal;

interface Refusal {
  status: number;
  code: string;
  reason: string;
}

interface Route {
  method: "GET" | "POST";
  path: RegExp;
  name: string;
  prepare?: (call: Call) => Prepared;
}

interface Call {
  request: Request;
  query: URLSearchParams;
  bytes: Uint8Array<ArrayBuffer>;
  config: BoardGatewayConfig;
  kind: string;
}

const ID = "([A-Za-z0-9_:-]{1,200})";
const CLAIM_WRITES = "(?:claim|renew|complete|fail|block|release)";

const ROUTES: Route[] = [
  { method: "GET", path: /^\/me$/, name: "GET /me" },
  { method: "GET", path: new RegExp(`^/messages/${ID}$`), name: "GET /messages/:id" },
  { method: "GET", path: new RegExp(`^/attachments/${ID}$`), name: "GET /attachments/:id" },
  { method: "GET", path: /^\/events$/, name: "GET /events", prepare: oneShotFeedRead },
  { method: "POST", path: /^\/tasks\/claim$/, name: "POST /tasks/claim", prepare: claimAndWait },
  {
    method: "POST",
    path: new RegExp(`^/tasks/${ID}/${CLAIM_WRITES}$`),
    name: "POST /tasks/:id/<claim write>",
  },
  { method: "POST", path: /^\/messages$/, name: "POST /messages", prepare: replyOnly },
  { method: "POST", path: /^\/attachments$/, name: "POST /attachments" },
];

export function createBoardGatewayHandler(
  options: BoardGatewayOptions,
): (request: Request) => Promise<Response> {
  const log = options.log ?? ((entry) => console.info(JSON.stringify(entry)));

  return async (request) => {
    const url = new URL(request.url);
    const { path, query } = boardPath(url);
    const route = ROUTES.find((r) => r.method === request.method && r.path.test(path));
    const id = route?.path.exec(path)?.[1];
    const entry: Record<string, unknown> = {
      event: "board-gateway",
      method: request.method,
      route: route?.name ?? "unknown",
      ...(id ? { id } : {}),
    };
    const refuse = ({ status, code, reason }: Refusal, outcome = "rejected") => {
      log({ ...entry, status, outcome, reason });
      return Response.json(
        { error: { code, message: reason } },
        { status, headers: { "cache-control": "no-store" } },
      );
    };

    let config: BoardGatewayConfig;
    try {
      config = options.config();
    } catch (error) {
      if (error instanceof BridgeConfigError) {
        const reason = `bridge misconfigured: ${error.message}`;
        return refuse({ status: 500, code: "gateway_misconfigured", reason }, "failed");
      }
      throw error;
    }
    const authenticated = authenticateAgent(
      config,
      request.headers.get("authorization"),
      (options.now ?? Date.now)(),
    );
    if ("refusal" in authenticated) {
      const { status, code, reason, outcome } = authenticated.refusal;
      return refuse({ status, code, reason }, outcome);
    }
    const { caller } = authenticated;
    entry.agent = caller.name;
    const work = ROLE_WORK[caller.role];
    if (!work) {
      return refuse({
        status: 403,
        code: "forbidden",
        reason: `the Board gateway serves no ${caller.role} sessions`,
      });
    }
    if (!route) {
      return refuse({
        status: 403,
        code: "forbidden",
        reason: `the Board gateway does not allow ${request.method} ${path}`,
      });
    }
    const bytes = new Uint8Array(await request.arrayBuffer());
    const prepared = route.prepare?.({ request, query, bytes, config, kind: work.kind }) ?? {};
    if ("status" in prepared) return refuse(prepared);

    const search = query.size > 0 ? `?${query}` : "";
    const headers: Record<string, string> = {};
    for (const name of FORWARDED_REQUEST_HEADERS) {
      const value = request.headers.get(name);
      if (value !== null) headers[name] = value;
    }
    let answer: Response;
    try {
      answer = await options.board
        .as(work.profile, { can: `${config.boardChannel}=read,post,label` })
        .request(`${path}${search}`, {
          method: request.method,
          headers,
          ...(request.method === "POST" ? { body: prepared.body ?? bytes } : {}),
        });
    } catch (error) {
      if (error instanceof BoardError) {
        const status = error.status >= 400 ? error.status : 502;
        return refuse({ status, code: error.code, reason: error.message }, "failed");
      }
      throw error;
    }
    const returned = new Headers({ "cache-control": "no-store" });
    for (const name of RETURNED_RESPONSE_HEADERS) {
      const value = answer.headers.get(name);
      if (value !== null) returned.set(name, value);
    }
    log({ ...entry, status: answer.status, outcome: "forwarded" });
    return new Response(answer.body, { status: answer.status, headers: returned });
  };
}

function boardPath(url: URL): { path: string; query: URLSearchParams } {
  const query = new URLSearchParams(url.searchParams);
  const rewritten = query.get(BOARD_PATH_PARAM);
  query.delete(BOARD_PATH_PARAM);
  if (url.pathname.startsWith(`${BOARD_GATEWAY_PREFIX}/`)) {
    return { path: url.pathname.slice(BOARD_GATEWAY_PREFIX.length), query };
  }
  if (url.pathname === BOARD_GATEWAY_PREFIX && rewritten) {
    return { path: `/${rewritten.replace(/^\/+/, "")}`, query };
  }
  return { path: url.pathname, query };
}

function oneShotFeedRead({ request, query }: Call): Prepared {
  if (request.headers.get("accept")?.includes("text/event-stream")) {
    return refused("the Board gateway does not serve the event stream; poll with wait 0");
  }
  const wait = query.get("wait");
  if (wait !== null && Number(wait) !== 0) {
    return refused("the Board gateway allows only one-shot feed reads (wait absent or 0)");
  }
  return {};
}

function claimAndWait({ bytes, config, kind }: Call): Prepared {
  const body = jsonObject(bytes);
  if (!body) return invalid("claim-and-wait takes a JSON object");
  const { from: _from, ...rest } = body;
  const claim: Record<string, unknown> = {
    ...rest,
    channel: config.boardChannel,
    label: { kind },
  };
  if (claim.wait !== undefined) {
    if (typeof claim.wait !== "number" || !Number.isFinite(claim.wait)) {
      return invalid("wait must be a number of seconds");
    }
    claim.wait = Math.min(claim.wait, CLAIM_WAIT_CAP_S);
  }
  return { body: new TextEncoder().encode(JSON.stringify(claim)) };
}

function replyOnly({ bytes }: Call): Prepared {
  const body = jsonObject(bytes);
  if (!body) return invalid("a post takes a JSON object");
  if (typeof body.re !== "string" || body.re === "" || body.channel !== undefined) {
    return refused("the Board gateway allows only replies (re), never new threads");
  }
  if (body.id !== undefined) {
    return refused("the Board gateway does not take a caller-chosen post id; Board assigns it");
  }
  return {};
}

function jsonObject(bytes: Uint8Array): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(new TextDecoder().decode(bytes));
    return value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function refused(reason: string): Refusal {
  return { status: 403, code: "forbidden", reason };
}

function invalid(reason: string): Refusal {
  return { status: 400, code: "invalid_request", reason };
}
