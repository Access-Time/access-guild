import { type Board, board } from "@vercel/board";
import type { ReviewTaskBoard } from "./admission.ts";
import {
  DEFAULT_REGISTRY_CHANNEL,
  REGISTRY_PROFILE,
  type RegistryBoard,
} from "./agent-registry.ts";
import type { BoardGatewayBoard } from "./board-gateway.ts";
import type { RepositoryAccessBoard } from "./repository-access.ts";

export const PRODUCER_PROFILE = "bridge";
export const BOARD_ROUTE_BASE = "/api/board";

let deployment: Board | undefined;
let producer: Board | undefined;

function deploymentBoard(): Board {
  deployment ??= board(
    process.env.BOARD_NAME?.trim() ? { name: process.env.BOARD_NAME.trim(), ensure: false } : {},
  );
  return deployment;
}

function producerBoard(): Board {
  producer ??= deploymentBoard().as(process.env.BOARD_PRODUCER_PROFILE?.trim() || PRODUCER_PROFILE);
  return producer;
}

export const reviewTasks: ReviewTaskBoard = {
  me: () => producerBoard().me(),
  label: (id, change) => producerBoard().label(id, change),
  tasks: {
    create: (channel, input) => producerBoard().tasks.create(channel, input),
    list: (query) => producerBoard().tasks.list(query),
    cancel: (id, reason) => producerBoard().tasks.cancel(id, reason),
  },
};

export const reviewTaskReader: RepositoryAccessBoard = {
  me: () => producerBoard().me(),
  thread: (id, range) => producerBoard().thread(id, range),
};

export const gatewayBoard: BoardGatewayBoard = {
  as: (profile, options) => deploymentBoard().as(profile, options),
};

let registry: Board | undefined;

function registryHandle(): Board {
  const channel = process.env.BOARD_AGENT_REGISTRY_CHANNEL?.trim() || DEFAULT_REGISTRY_CHANNEL;
  registry ??= deploymentBoard().as(REGISTRY_PROFILE, { can: `${channel}=read,post,label` });
  return registry;
}

export const registryBoard: RegistryBoard = {
  me: () => registryHandle().me(),
  threads: (query) => registryHandle().threads(query),
  post: (channel, input) => registryHandle().post(channel, input),
  edit: (id, text, options) => registryHandle().edit(id, text, options),
  label: (id, change) => registryHandle().label(id, change),
};
