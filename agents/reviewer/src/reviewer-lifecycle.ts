import {
  type AgentLifecycle,
  type AgentLifecycleOptions,
  startAgentLifecycle,
} from "@access-guild/agent-runtime/agent-lifecycle";
import { writableDirProblem } from "@access-guild/agent-runtime/writable-dir";
import { startBoardRuntime } from "./board/board-runtime.ts";
import { DEFAULT_WORKSPACE_DIR } from "./tools/review-tools.ts";

export function startReviewerLifecycle(
  env: NodeJS.ProcessEnv = process.env,
  options: Omit<AgentLifecycleOptions, "checks" | "start"> = {},
): AgentLifecycle {
  return startAgentLifecycle({
    ...options,
    checks: [() => writableDirProblem(env.REVIEW_WORKSPACE_DIR ?? DEFAULT_WORKSPACE_DIR)],
    start: (onHalt) => startBoardRuntime(env, onHalt),
  });
}
