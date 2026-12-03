import { type Board, board } from "@vercel/board";
import type { ReviewTaskBoard } from "./admission.ts";
import {
  DEFAULT_REGISTRY_CHANNEL,
  REGISTRY_PROFILE,
  type RegistryBoard,
} from "./agent-registry.ts";
import type { BoardGatewayBoard } from "./board-gateway.ts";
import type { RepositoryAccessBoard } from "./repository-access.ts";

/** Default producer profile: the bridge deployment writes review tasks as `<project principal>+github-bridge`. */
export const PRODUCER_PROFILE = "github-bridge";
/** Where the deployment's Board route is mounted; Vercel's Board API wakes it below this path. */
export const BOARD_ROUTE_BASE = "/api/board";

let deployment: Board | undefined;
let producer: Board | undefined;

/**
 * The bridge deployment's Board handle. On Vercel it authenticates with the deployment's OIDC
 * token as its project, so no Board credential is stored; `BOARD_NAME` picks a named team board.
 */
function deploymentBoard(): Board {
  deployment ??= board(
    process.env.BOARD_NAME?.trim() ? { name: process.env.BOARD_NAME.trim(), ensure: false } : {},
  );
  return deployment;
}

/**
 * The producer profile of the deployment's handle. Webhook admission and reconciliation share
 * it, so both write as the same producer profile and their idempotency keys meet.
 */
function producerBoard(): Board {
  producer ??= deploymentBoard().as(process.env.BOARD_PRODUCER_PROFILE?.trim() || PRODUCER_PROFILE);
  return producer;
}

/** Resolves the handle on first use, so a module load never touches Board. */
export const reviewTasks: ReviewTaskBoard = {
  me: () => producerBoard().me(),
  label: (id, change) => producerBoard().label(id, change),
  tasks: {
    create: (channel, input) => producerBoard().tasks.create(channel, input),
    list: (query) => producerBoard().tasks.list(query),
    cancel: (id, reason) => producerBoard().tasks.cancel(id, reason),
  },
};

/** The same producer handle, reading only: its identity and a review task's thread root. */
export const reviewTaskReader: RepositoryAccessBoard = {
  me: () => producerBoard().me(),
  thread: (id, range) => producerBoard().thread(id, range),
};

/** The deployment's handle for the Board gateway, which acts only through its `reviewer` profile. */
export const gatewayBoard: BoardGatewayBoard = {
  as: (profile, options) => deploymentBoard().as(profile, options),
};

let registry: Board | undefined;

/**
 * The deployment's handle as the agent registry's author, `<principal>+registry`, narrowed to the
 * registry channel: it can neither read nor write review tasks.
 */
function registryHandle(): Board {
  const channel = process.env.BOARD_AGENT_REGISTRY_CHANNEL?.trim() || DEFAULT_REGISTRY_CHANNEL;
  registry ??= deploymentBoard().as(REGISTRY_PROFILE, { can: `${channel}=read,post,label` });
  return registry;
}

/** Resolves the registry handle on first use, so a module load never touches Board. */
export const registryBoard: RegistryBoard = {
  me: () => registryHandle().me(),
  threads: (query) => registryHandle().threads(query),
  post: (channel, input) => registryHandle().post(channel, input),
  edit: (id, text, options) => registryHandle().edit(id, text, options),
  label: (id, change) => registryHandle().label(id, change),
};
