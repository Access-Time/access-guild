import type { AgentRole } from "@access-guild/contracts/agent-roles";
import { api } from "@access-guild/hub/api";
import { ConvexClient } from "convex/browser";
import { ConvexError, type GenericId } from "convex/values";
import { z } from "zod";
import { readMachineKey } from "./board-access.ts";
import { type BoardClient, BoardRefusal, type HeldTask, REFUSAL_CODES } from "./board-client.ts";

export interface ConvexBoardOptions {
  hubUrl: string;
  machineKeyFile: string;
  role: AgentRole;
}

const refusal = z.object({ code: z.enum(REFUSAL_CODES), reason: z.string() });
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
  const machineKey = () => readMachineKey(machineKeyFile, role);
  const held = ({ taskId, epoch }: HeldTask) => ({
    machineKey: machineKey(),
    taskId: taskIdOf(taskId),
    epoch,
  });
  return {
    whoami: () => called(() => client.query(api.board.whoami, { machineKey: machineKey() })),
    watchClaimable(onTask, onError) {
      const unsubscribe = client.onUpdate(
        api.board.nextClaimable,
        { machineKey: machineKey() },
        (taskId) => onTask(taskId),
        (error) => onError(refusalFrom(error)),
      );
      return () => unsubscribe();
    },
    claim: ({ taskId, leaseMs, deadlineMs }) =>
      called(() =>
        client.mutation(api.board.claim, {
          machineKey: machineKey(),
          taskId: taskIdOf(taskId),
          leaseMs,
          deadlineMs,
        }),
      ),
    startAttempt: (input) => called(() => client.mutation(api.board.startAttempt, held(input))),
    endAttempt: async ({ attemptId, outcome, cause, sessions, ...input }) => {
      await called(() =>
        client.mutation(api.board.endAttempt, {
          ...held(input),
          attemptId,
          outcome,
          sessions,
          ...(cause === undefined ? {} : { cause }),
        }),
      );
    },
    renew: ({ leaseMs, ...input }) =>
      called(() => client.mutation(api.board.renew, { ...held(input), leaseMs })),
    release: async ({ reason, cause, ...input }) => {
      await called(() => client.mutation(api.board.release, { ...held(input), reason, cause }));
    },
    fail: async ({ reason, marker, ...input }) => {
      await called(() =>
        client.mutation(api.board.fail, {
          ...held(input),
          reason,
          ...(marker === undefined ? {} : { marker }),
        }),
      );
    },
    uploadReport: async ({ body, ...input }) => {
      const url = await called(() => client.mutation(api.board.uploadUrl, held(input)));
      const response = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
      });
      if (!response.ok) throw new Error(`the hub answered ${response.status} to the report upload`);
      return uploaded.parse(await response.json()).storageId;
    },
    complete: async ({ attemptId, storageId, sha256, summary, ...input }) => {
      await called(() =>
        client.action(api.board.complete, {
          ...held(input),
          attemptId,
          storageId: storageId as GenericId<"_storage">,
          sha256,
          summary,
        }),
      );
    },
    repositoryAccess: (input) =>
      called(() => client.action(api.repositories.repositoryAccess, held(input))),
    close: () => client.close(),
  };
}
