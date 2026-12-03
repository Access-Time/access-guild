import { type Board, BoardError } from "@vercel/board";
import { BridgeConfigError } from "./admission.ts";
import { type AgentAccessConfig, authenticateAgent } from "./agent-access.ts";

/** Where the gateway serves Board's HTTP API: the reviewer's `BOARD_URL` is `<bridge>/api/board-gateway`. */
export const BOARD_GATEWAY_PREFIX = "/api/board-gateway";
/**
 * The query parameter a deployment rewrite may carry the Board path in, when the function sees
 * the rewritten URL rather than the one the caller sent.
 */
export const BOARD_PATH_PARAM = "board-path";
/**
 * The Board profile each agent role writes as through the gateway, so trust rules stay per role:
 * a `reviewer` session writes as `<bridge principal>+reviewer`. A role absent here is refused.
 */
const ROLE_PROFILES: Partial<Record<string, string>> = { reviewer: "reviewer" };
/** Claim-and-wait never holds longer than this, so a request fits the function's time limit. */
const CLAIM_WAIT_CAP_S = 25;
/** Request headers Board needs from the caller; everything else, credentials included, is dropped. */
const FORWARDED_REQUEST_HEADERS = ["content-type", "x-board-filename"];
/** Response headers the caller needs from Board. */
const RETURNED_RESPONSE_HEADERS = [
  "content-type",
  "content-disposition",
  "content-security-policy",
  "x-content-type-options",
  "retry-after",
];

export interface BoardGatewayConfig extends AgentAccessConfig {
  /** The one channel the gateway narrows every call to. */
  reviewChannel: string;
}

/** The bridge's own Board handle; the gateway acts only through its `reviewer` profile. */
export type BoardGatewayBoard = Pick<Board, "as">;

export interface BoardGatewayOptions {
  /** Throws a `BridgeConfigError` naming what is missing; never echoes values. */
  config: () => BoardGatewayConfig;
  board: BoardGatewayBoard;
  log?: (entry: Record<string, unknown>) => void;
  /** Milliseconds clock session tokens are checked against. */
  now?: () => number;
}

/** What one allowed route forwards: the body as it goes to Board, or a refusal. */
type Prepared = { body?: Uint8Array<ArrayBuffer> } | Refusal;

interface Refusal {
  status: number;
  code: string;
  reason: string;
}

interface Route {
  method: "GET" | "POST";
  /** Matches the Board path; a capture group is the target's ID. */
  path: RegExp;
  name: string;
  prepare?: (call: Call) => Prepared;
}

interface Call {
  request: Request;
  query: URLSearchParams;
  bytes: Uint8Array<ArrayBuffer>;
  config: BoardGatewayConfig;
}

/** A message, task or attachment ID: never a path separator, dot or escape. */
const ID = "([A-Za-z0-9_:-]{1,200})";
const CLAIM_WRITES = "(?:claim|renew|complete|fail|block|release)";

/**
 * Everything the reviewer's own task work needs, and nothing else. There is no label, edit,
 * cancel or top-level route: the gateway writes as the bridge's principal, and the bridge trusts
 * its own `publication`, `superseded-by` and `head` labels when it publishes and recovers.
 */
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

/**
 * The Board gateway: Board's HTTP API under `/api/board-gateway`, for the reviewer. The caller
 * authenticates with a session token of a paired machine and holds no Board credential; the gateway forwards an allowlist of the reviewer's own task work
 * with the bridge's Board handle (deployment OIDC on Vercel), as the profile its role names
 * (`reviewer`), narrowed to `<review channel>=read,post,label`. Whatever profile, narrowing or
 * credential the caller sent is dropped. Anything off the allowlist is refused with 403 before
 * Board is called. Board's answers and errors pass through unchanged. One log line per request
 * carries its route, the machine's name and the outcome, never credentials, claim tokens or
 * message text.
 */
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
    const profile = ROLE_PROFILES[caller.role];
    if (!profile) {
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
    const prepared = route.prepare?.({ request, query, bytes, config }) ?? {};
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
        .as(profile, { can: `${config.reviewChannel}=read,post,label` })
        .request(`${path}${search}`, {
          method: request.method,
          headers,
          ...(request.method === "POST" ? { body: prepared.body ?? bytes } : {}),
        });
    } catch (error) {
      // The handle could not reach Board: answered as Board's own outage would be.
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

/**
 * The Board path a request names and its own query: from the URL the caller sent, or from the
 * rewrite's parameter when the function sees the rewritten URL.
 */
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

/** Feed reads answer at once: no event stream, and no `wait` that holds the connection. */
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

/**
 * Claim-and-wait as the reviewer may use it: in the review channel, for `kind=review` tasks the
 * bridge's principal owns, waiting at most 25 seconds, whatever the caller asked for.
 */
function claimAndWait({ bytes, config }: Call): Prepared {
  const body = jsonObject(bytes);
  if (!body) return invalid("claim-and-wait takes a JSON object");
  const { from: _from, ...rest } = body;
  const claim: Record<string, unknown> = {
    ...rest,
    channel: config.reviewChannel,
    label: { kind: "review" },
  };
  if (claim.wait !== undefined) {
    if (typeof claim.wait !== "number" || !Number.isFinite(claim.wait)) {
      return invalid("wait must be a number of seconds");
    }
    claim.wait = Math.min(claim.wait, CLAIM_WAIT_CAP_S);
  }
  return { body: new TextEncoder().encode(JSON.stringify(claim)) };
}

/**
 * A post through the gateway is a reply in a thread (`re`), never a new thread, and Board chooses
 * its ID. The gateway posts with the bridge's own principal, so a caller-chosen ID could be one
 * the bridge derives for its own records (`key:<bridge principal>:…`, from public inputs) and
 * take it first: a publication attempt's lock, for one.
 */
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
