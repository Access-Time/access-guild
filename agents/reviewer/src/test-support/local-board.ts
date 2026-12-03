import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  formatReviewTaskText,
  REVIEW_REQUEST_SCHEMA,
  type ReviewRequest,
} from "@access-guild/contracts";
import { agentKeyFingerprint } from "@access-guild/contracts/agent-pairing";
import {
  GATEWAY_ACCESS_KEY,
  GATEWAY_ADMIN_SECRET,
  type ServedBoardGateway,
  serveBoardGateway,
} from "@access-guild/github/board-gateway";
import { type Board, board } from "@vercel/board";
import { local } from "@vercel/board/backend-local";
import { reviewerBoard } from "../board-access.ts";

/**
 * The bridge deployment's principal on the local board. The reviewer writes as it too, through
 * the Board gateway, with the profile the gateway fixes: `<bridge principal>+reviewer`.
 */
export const REVIEWER_PRINCIPAL = "vercel:project:prj_bridge:production";
/** The only producer the reviewer trusts: the bridge producer actor. */
export const BRIDGE_PRODUCER = `${REVIEWER_PRINCIPAL}+github-bridge`;
/** What the bridge deployment's OIDC token stands for on the local board. */
const BRIDGE_TOKEN = "bridge-board-token-for-tests";

/**
 * A local Board behind the Board gateway, both over real HTTP, as the reviewer reaches the hosted
 * board through the deployed bridge. The reviewer holds only the reviewer access key; the gateway
 * reaches Board as the bridge's principal and writes as its `reviewer` profile, narrowed to the
 * review channel. The bridge producer is that same principal with the `github-bridge` profile;
 * an impostor is the board's in-process handle, a distinct owner (`board:client:impostor`). It
 * proves the reviewer's lifecycle against real gateway rules and claim and lease semantics,
 * never hosted behavior.
 */
export interface LocalBoard {
  /** The reviewer's handle, made as the runtime makes it: the gateway URL and the access key. */
  reviewer: Board;
  /** Another process of the same reviewer: same key, same profile, its own claims. */
  reviewerProcess(): Board;
  /**
   * A reviewer process that can be killed: after `kill()` none of its requests reach the gateway,
   * as when its container dies mid-work. It never releases its claim; the lease must run out.
   * `killOn` kills it as it is about to send a matching request, which then never lands.
   */
  killableProcess(killOn?: (request: { method: string; path: string }) => boolean): Promise<{
    board: Board;
    kill(): void;
    killed(): boolean;
  }>;
  /** The bridge producer (`<bridge principal>+github-bridge`): admits trusted review tasks. */
  bridge: Board;
  /** The bridge deployment's own handle, to write as another of its profiles. */
  bridgeDeployment: Board;
  /** Another principal that may post and label in the review channel. */
  impostor: Board;
  /** The actor the reviewer trusts: `BOARD_TRUSTED_PRODUCER`. */
  trustedProducer: string;
  /** The reviewer access key the reviewer holds, to check nothing it writes carries it. */
  reviewerToken: string;
  /**
   * The reviewer's settings for its Board handle: the legacy key in `keyFile`, and `agentKeyFile`,
   * which holds nothing until `pair()` pairs this machine.
   */
  settings: { gatewayUrl: string; keyFile: string; agentKeyFile: string };
  /**
   * Pairs this machine with the bridge as `pnpm factory setup` does: a pairing code made with the
   * admin secret, a new Ed25519 key in `settings.agentKeyFile`, and the key's fingerprint.
   */
  pair(name?: string): Promise<{ fingerprint: string }>;
  /** Revokes a paired machine with the admin secret, as `pnpm factory agents revoke` does. */
  revoke(name?: string): Promise<void>;
  /**
   * The bridge between the reviewer and Board: the gateway's settings and log lines, and its
   * repository-access route (`acme/web` enabled) with the GitHub double behind it.
   */
  gateway: Pick<ServedBoardGateway, "config" | "logs" | "url" | "agentsUrl"> &
    Required<Pick<ServedBoardGateway, "repositoryAccess">>;
  /**
   * Intercepts the reviewer's requests at the HTTP boundary, before the gateway sees them: a fault
   * answers a Response of its own (the gateway unreachable, a 5xx) or runs something first
   * (another process taking the task over) and answers nothing to let the request through.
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
  /** Sends the request on to the gateway and answers its response, for a fault that changes it. */
  forward(): Promise<Response>;
  /** Sends another request to the gateway with the reviewer's key, as the reviewer could. */
  send(method: string, path: string, body?: unknown): Promise<Response>;
}) => Response | undefined | Promise<Response | undefined>;

/** Request headers a front passes on: the reviewer's own, without hop-by-hop ones. */
const HOP_BY_HOP = new Set(["host", "connection", "content-length", "transfer-encoding"]);

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function answer(res: ServerResponse, response: Response) {
  const headers = Object.fromEntries(response.headers);
  delete headers["content-encoding"];
  delete headers["content-length"];
  res.writeHead(response.status, headers);
  res.end(Buffer.from(await response.arrayBuffer()));
}

export async function startLocalBoard(channel = "review"): Promise<LocalBoard> {
  const saved = { BOARD_URL: process.env.BOARD_URL, BOARD_TOKEN: process.env.BOARD_TOKEN };
  const servers: Server[] = [];
  const dir = mkdtempSync(join(tmpdir(), "reviewer-key-"));

  // The bridge deployment's connection to Board: every request on it carries the bridge's own
  // credential, as its OIDC token does on Vercel, whatever the process's environment holds.
  let team: Board | undefined;
  let boardOrigin = "";
  const connection = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const headers = new Headers(req.headers as Record<string, string>);
    headers.set("authorization", `Bearer ${BRIDGE_TOKEN}`);
    const method = req.method ?? "GET";
    await answer(
      res,
      await (team as Board).fetch(
        new Request(`${boardOrigin}${req.url}`, {
          method,
          headers,
          ...(method === "GET" || method === "HEAD" ? {} : { body: Buffer.concat(chunks) }),
        }),
      ),
    );
  });
  servers.push(connection);
  boardOrigin = await listen(connection);
  const boardUrl = `${boardOrigin}/api/board`;
  team = board({
    backend: local({ memory: true }),
    url: boardUrl,
    basePath: "/api/board",
    authenticate: ({ credential }) =>
      credential === BRIDGE_TOKEN
        ? { id: REVIEWER_PRINCIPAL, kind: "deployment", handle: "access-guild-bridge" }
        : null,
  });
  // As on the hosted board: the bridge project's production deployment may work review tasks.
  // It may post beside the review channel too, so tests can place its tasks where the reviewer
  // must not work them; the gateway still narrows the reviewer to the review channel.
  await team.createGrant({
    principals: [{ kind: "project", project: "prj_bridge", environments: ["production"] }],
    can: {
      [channel]: ["read", "post", "label"],
      [`${channel}-elsewhere`]: ["read", "post", "label"],
      // The agent registry the bridge keeps for paired machines.
      agents: ["read", "post", "label"],
    },
  });

  // The bridge deployment's handle: the gateway's, and the producer's that admits review tasks.
  process.env.BOARD_URL = boardUrl;
  const deployment = board();
  // The bridge serves repository access beside the gateway, reading tasks as its producer.
  const gateway = await serveBoardGateway({
    board: deployment,
    reviewChannel: channel,
    repositoryAccess: { board: deployment.as("github-bridge"), allowedRepositories: ["acme/web"] },
  });

  const keyFile = join(dir, "reviewer-access-key");
  writeFileSync(keyFile, `${GATEWAY_ACCESS_KEY}\n`, { mode: 0o600 });

  let fault: Fault | null = null;
  const send = (method: string, path: string, body?: unknown) =>
    fetch(`${gateway.url}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${GATEWAY_ACCESS_KEY}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  // The reviewer's side of the network: what reaches the gateway passes here first.
  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const url = req.url ?? "";
    const path = url.replace(/^\/api\/board-gateway/, "").replace(/\?.*$/, "");
    const method = req.method ?? "GET";
    // The bridge's agent pairing routes on the same origin as the gateway.
    if (url.startsWith("/api/agents")) {
      const agents = await fetch(`${gateway.agentsUrl}${url.slice("/api/agents".length)}`, {
        method,
        headers: { "content-type": "application/json" },
        ...(method === "GET" ? {} : { body: Buffer.concat(chunks) }),
      });
      await answer(res, agents);
      return;
    }
    const forward = () => {
      const headers = new Headers();
      for (const [name, value] of Object.entries(req.headers)) {
        if (value !== undefined && !HOP_BY_HOP.has(name)) {
          headers.set(name, Array.isArray(value) ? value.join(", ") : value);
        }
      }
      return fetch(`${gateway.url}${url.replace(/^\/api\/board-gateway/, "")}`, {
        method,
        headers,
        ...(method === "GET" || method === "HEAD" ? {} : { body: Buffer.concat(chunks) }),
      });
    };
    const query = new URL(url, "http://reviewer").searchParams;
    try {
      const injected = await fault?.({ method, path, query, forward, send });
      await answer(res, injected ?? (await forward()));
    } catch {
      req.socket.destroy();
    }
  };
  const front = createServer(handle);
  servers.push(front);
  const settings = {
    gatewayUrl: `${await listen(front)}/api/board-gateway`,
    keyFile,
    agentKeyFile: join(dir, "agent-key"),
  };
  const admin = (path: string, body: unknown) =>
    fetch(`${gateway.agentsUrl}${path}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${GATEWAY_ADMIN_SECRET}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });

  const reviewerProcess = () => reviewerBoard(settings);
  const reviewer = reviewerProcess();
  return {
    reviewer,
    reviewerProcess,
    async killableProcess(killOn) {
      // Its own front to the same gateway, so its requests can be cut off without the others'.
      let dead = false;
      const own = createServer((req, res) => {
        const path = (req.url ?? "").replace(/^\/api\/board-gateway/, "").replace(/\?.*$/, "");
        if (!dead && killOn?.({ method: req.method ?? "GET", path })) dead = true;
        if (dead) {
          req.socket.destroy();
          return;
        }
        handle(req, res);
      });
      servers.push(own);
      const ownUrl = `${await listen(own)}/api/board-gateway`;
      return {
        board: reviewerBoard({ gatewayUrl: ownUrl, keyFile }),
        kill: () => {
          dead = true;
        },
        killed: () => dead,
      };
    },
    bridge: deployment.as("github-bridge"),
    bridgeDeployment: deployment,
    impostor: team.as("impostor"),
    trustedProducer: BRIDGE_PRODUCER,
    reviewerToken: GATEWAY_ACCESS_KEY,
    settings,
    async pair(name = "test-machine") {
      const { code } = (await (
        await admin("/pairing-codes", { name, roles: ["reviewer"] })
      ).json()) as { code: string };
      const { publicKey, privateKey } = generateKeyPairSync("ed25519");
      const raw = publicKey.export({ format: "jwk" }).x as string;
      const paired = await fetch(`${gateway.agentsUrl}/pair`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code, name, publicKey: raw }),
      });
      if (paired.status !== 201) throw new Error(`pairing failed: ${paired.status}`);
      rmSync(settings.agentKeyFile, { force: true });
      writeFileSync(
        settings.agentKeyFile,
        privateKey.export({ format: "pem", type: "pkcs8" }) as string,
        { mode: 0o600 },
      );
      return { fingerprint: agentKeyFingerprint(raw) };
    },
    async revoke(name = "test-machine") {
      const revoked = await admin("/revoke", { name });
      if (revoked.status !== 200) throw new Error(`revocation failed: ${revoked.status}`);
    },
    gateway: gateway as LocalBoard["gateway"],
    intercept(next) {
      fault = next;
    },
    async close() {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      await gateway.close();
      for (const open of servers) {
        open.closeAllConnections();
        await new Promise((resolve) => open.close(resolve));
      }
      rmSync(dir, { recursive: true, force: true });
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
