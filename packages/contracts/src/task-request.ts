import { z } from "zod";
import { gitHubPullRequest } from "./subjects/github-pull-request.ts";

export const TASK_REQUEST_SCHEMA = "access-guild.task-request/v1";

export const taskTrigger = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("automatic") }).strict(),
  z
    .object({
      kind: z.literal("manual"),
      commentId: z.number().int().positive(),
      sender: z.string().min(1).max(100),
    })
    .strict(),
]);

export const subject = z.discriminatedUnion("source", [gitHubPullRequest]);

export const taskRequest = z
  .object({
    schema: z.literal(TASK_REQUEST_SCHEMA),
    requestId: z.string().min(1).max(200),
    trigger: taskTrigger,
    subject,
  })
  .strict();

export type TaskTrigger = z.infer<typeof taskTrigger>;
export type Subject = z.infer<typeof subject>;
export type SubjectSource = Subject["source"];
export type TaskRequest = z.infer<typeof taskRequest>;
export type TaskRequestOf<S extends SubjectSource> = TaskRequest & {
  subject: Extract<Subject, { source: S }>;
};
