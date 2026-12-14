import type { AgentRole } from "@access-guild/contracts/agent-roles";
import { refusal } from "@access-guild/contracts/refusal";
import { api } from "@access-guild/hub/api";
import { ConvexClient } from "convex/browser";
import type { FunctionArgs, FunctionReference, FunctionReturnType } from "convex/server";
import { ConvexError, type GenericId } from "convex/values";
import { z } from "zod";
import { readMachineKey } from "./board-access.ts";
import { type BoardClient, BoardRefusal, type HeldTask } from "./board-client.ts";

export interface ConvexBoardOptions {
  hubUrl: string;
  machineKeyFile: string;
  role: AgentRole;
}

export interface HubConnection {
  query<Query extends FunctionReference<"query">>(
    query: Query,
    args: FunctionArgs<Query>,
  ): Promise<FunctionReturnType<Query>>;
  mutation<Mutation extends FunctionReference<"mutation">>(
    mutation: Mutation,
    args: FunctionArgs<Mutation>,
  ): Promise<FunctionReturnType<Mutation>>;
  action<Action extends FunctionReference<"action">>(
    action: Action,
    args: FunctionArgs<Action>,
  ): Promise<FunctionReturnType<Action>>;
  watch<Query extends FunctionReference<"query">>(
    query: Query,
    args: FunctionArgs<Query>,
    onUpdate: (result: FunctionReturnType<Query>) => void,
    onError: (error: unknown) => void,
  ): () => void;
  upload(url: string, body: Uint8Array): Promise<string>;
  close(): Promise<void>;
}

const uploaded = z.object({ storageId: z.string().min(1) });

const refusalFrom = (error: unknown): unknown => {
  if (!(error instanceof ConvexError)) return error;
  const parsed = refusal.safeParse(error.data);
  return parsed.success ? new BoardRefusal(parsed.data.code, parsed.data.reason) : error;
};

async function called<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    throw refusalFrom(error);
  }
}

const taskIdOf = (taskId: string) => taskId as GenericId<"tasks">;

export function convexBoardClient({
  hubUrl,
  machineKeyFile,
  role,
}: ConvexBoardOptions): BoardClient {
  const client = new ConvexClient(hubUrl, { skipConvexDeploymentUrlCheck: true });
  const connection: HubConnection = {
    query: (query, args) => client.query(query, args),
    mutation: (mutation, args) => client.mutation(mutation, args),
    action: (action, args) => client.action(action, args),
    watch: (query, args, onUpdate, onError) => {
      const unsubscribe = client.onUpdate(query, args, onUpdate, onError);
      return () => unsubscribe();
    },
    async upload(url, body) {
      const response = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
      });
      if (!response.ok) throw new Error(`the hub answered ${response.status} to the report upload`);
      return uploaded.parse(await response.json()).storageId;
    },
    close: () => client.close(),
  };
  return hubBoardClient(connection, () => readMachineKey(machineKeyFile, role));
}

export function hubBoardClient(hub: HubConnection, machineKey: () => string): BoardClient {
  const held = ({ taskId, epoch }: HeldTask) => ({
    machineKey: machineKey(),
    taskId: taskIdOf(taskId),
    epoch,
  });
  return {
    whoami: () => called(() => hub.query(api.board.whoami, { machineKey: machineKey() })),
    watchClaimable: (onTask, onError) =>
      hub.watch(
        api.board.nextClaimable,
        { machineKey: machineKey() },
        (taskId) => onTask(taskId),
        (error) => onError(refusalFrom(error)),
      ),
    claim: ({ taskId, leaseMs, deadlineMs }) =>
      called(() =>
        hub.mutation(api.board.claim, {
          machineKey: machineKey(),
          taskId: taskIdOf(taskId),
          leaseMs,
          deadlineMs,
        }),
      ),
    startAttempt: (input) => called(() => hub.mutation(api.board.startAttempt, held(input))),
    endAttempt: async ({ attemptId, outcome, cause, sessions, ...input }) => {
      await called(() =>
        hub.mutation(api.board.endAttempt, {
          ...held(input),
          attemptId,
          outcome,
          sessions,
          ...(cause === undefined ? {} : { cause }),
        }),
      );
    },
    renew: ({ leaseMs, ...input }) =>
      called(() => hub.mutation(api.board.renew, { ...held(input), leaseMs })),
    release: async ({ reason, cause, ...input }) => {
      await called(() => hub.mutation(api.board.release, { ...held(input), reason, cause }));
    },
    fail: async ({ reason, marker, ...input }) => {
      await called(() =>
        hub.mutation(api.board.fail, {
          ...held(input),
          reason,
          ...(marker === undefined ? {} : { marker }),
        }),
      );
    },
    uploadReport: async ({ body, ...input }) => {
      const url = await called(() => hub.mutation(api.board.uploadUrl, held(input)));
      return hub.upload(url, body);
    },
    complete: async ({ attemptId, storageId, sha256, summary, ...input }) => {
      await called(() =>
        hub.action(api.board.complete, {
          ...held(input),
          attemptId,
          storageId: storageId as GenericId<"_storage">,
          sha256,
          summary,
        }),
      );
    },
    repositoryAccess: (input) =>
      called(() => hub.action(api.repositories.repositoryAccess, held(input))),
    previousReview: (input) => called(() => hub.action(api.board.previousReview, held(input))),
    close: () => hub.close(),
  };
}
