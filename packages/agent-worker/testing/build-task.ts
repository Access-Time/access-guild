import type { Board, MessageView } from "@vercel/board";
import type { AttemptInput, RunAttempt } from "../src/board/attempt.ts";
import type { Binding, TaskType } from "../src/board/task-type.ts";
import { recordingAnalysis } from "./worker-harness.ts";

export const BUILD_CHANNEL = "build";
export const BUILD_KIND = "build";

export interface BuildRequest {
  spec: string;
  version: string;
}
export type BuildSubject = { taskId: string; spec: string; version: string };
export interface BuildOutput {
  text: string;
}
export interface BuildResult {
  binding: Binding<BuildSubject>;
  text: string;
}

export type BuildTaskType = TaskType<BuildRequest, BuildSubject, BuildOutput, BuildResult>;

export function buildTaskType(kind = BUILD_KIND): BuildTaskType {
  return {
    kind,
    names: {
      worker: "builder",
      result: "artifact",
      subject: "spec",
      worked: "built",
      snapshot: "spec version",
    },
    parseRequest(text) {
      const value = JSON.parse(text) as Partial<BuildRequest>;
      if (typeof value.spec !== "string" || typeof value.version !== "string") {
        throw new Error("not a build request");
      }
      return { spec: value.spec, version: value.version };
    },
    subject: (taskId, request) => ({ taskId, spec: request.spec, version: request.version }),
    describe: ({ spec, version }) => `${spec}@${version}`,
    snapshot: ({ spec, version }) =>
      typeof spec === "string" && typeof version === "string" ? { spec, version } : null,
    bind(output, binding) {
      if (!output.text) throw new Error("the artifact is empty");
      return { binding, text: output.text };
    },
    parseResult(value) {
      const result = value as BuildResult;
      if (!result?.binding || typeof result.text !== "string") throw new Error("not an artifact");
      return result;
    },
    bindingOf: (result) => result.binding,
    summary: (result) => `Artifact for ${result.binding.spec}: ${result.text}`,
    outcome: () => "BUILT",
    completion: (result, stored) =>
      JSON.stringify({ attemptId: result.binding.attemptId, artifact: stored }),
  };
}

export interface BuildCompletion {
  attemptId: string;
  artifact: { message: string; attachment: string; sha256: string };
}

export const parseCompletion = (result: string | null | undefined): BuildCompletion =>
  JSON.parse(result ?? "") as BuildCompletion;

let sequence = 0;

export async function admitBuildTask(
  producer: Board,
  {
    channel = BUILD_CHANNEL,
    kind = BUILD_KIND,
    request,
    labels = {},
  }: {
    channel?: string;
    kind?: string;
    request?: BuildRequest;
    labels?: Record<string, string>;
  } = {},
): Promise<{ id: string; request: BuildRequest }> {
  sequence += 1;
  const admitted = request ?? { spec: `spec-${sequence}`, version: "v1" };
  const { task } = await producer.tasks.create(channel, {
    text: JSON.stringify(admitted),
    labels: { kind, ...labels },
    noSync: true,
  });
  return { id: task.id, request: admitted };
}

export const built: RunAttempt<BuildRequest, BuildOutput> = async ({ request, recordSession }) => {
  recordSession("ses_1");
  return { text: `built ${request.spec}` };
};

export const recordingBuild = (
  board: Board,
  answer: (input: AttemptInput<BuildRequest>) => Promise<BuildOutput> = built,
) => recordingAnalysis<BuildRequest, BuildOutput>(board, answer);

export const storedResults = (replies: MessageView[]) =>
  replies.filter((reply) => reply.attachments.length > 0);

export function recordsIn(replies: MessageView[], kind: string): Record<string, unknown>[] {
  const pattern = new RegExp(`\`\`\`${kind}\\n((?:(?!\`\`\`)[^\\n]*\\n)*?)\`\`\`$`);
  return replies.flatMap((reply) => {
    const body = reply.text.match(pattern)?.[1];
    return body === undefined ? [] : [JSON.parse(body)];
  });
}
