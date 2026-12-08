import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eveSessions } from "@access-guild/agent-runtime/eve-session";
import {
  type ScriptedEve,
  type ScriptedMessage,
  type ScriptedTurn,
  startScriptedEve,
} from "@access-guild/agent-runtime/testing/scripted-eve";
import type { TaskRequest } from "@access-guild/contracts/task-request";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { pullRequestTaskRequest } from "../../testing/pull-request-task-request.ts";
import { type AttemptInput, AttemptStopped } from "../board/attempt.ts";
import { AnalysisError, checkedSession } from "./checked-session.ts";

const RESULT = { verdict: "PASS" };

const report = z.object({ verdict: z.enum(["PASS", "FAIL"]) }).strict();

let eve: ScriptedEve | undefined;

afterEach(async () => {
  await eve?.close();
  eve = undefined;
});

const attemptInput = (
  more: Partial<AttemptInput<TaskRequest>> = {},
): AttemptInput<TaskRequest> => ({
  request: pullRequestTaskRequest(),
  taskId: "812",
  epoch: 1,
  attemptId: "review-812-e1-a1",
  signal: AbortSignal.timeout(30_000),
  recordSession: () => {},
  ...more,
});

async function startEve(
  script: (message: ScriptedMessage) => ScriptedTurn,
  options: { hang?: boolean } = {},
): Promise<ScriptedEve> {
  eve = await startScriptedEve({}, "reviewer", script, options);
  return eve;
}

function session(
  scripted: ScriptedEve,
  input: AttemptInput<TaskRequest> = attemptInput(),
  keyFile = scripted.keyFile,
  more: { check?: (output: z.infer<typeof report>) => string[]; bind?: () => unknown } = {},
) {
  return checkedSession({
    sessions: eveSessions({ baseUrl: scripted.url, keyFile, agent: "reviewer" }),
    input,
    brief: "Review the change.",
    resultName: "report",
    output: report,
    check: async (output) => more.check?.(output) ?? [],
    result: async (output, sessionId) => ({ ...output, sessions: [sessionId] }),
    bind: more.bind ?? (() => {}),
  });
}

const correctionOf = (issues: string[]) =>
  [
    "Your report cannot be accepted yet:",
    ...issues.map((issue) => `- ${issue}`),
    "",
    "Read what you still need, fix these points, and return the complete report again.",
  ].join("\n");

describe("checked session", () => {
  it("asks again in the same session when a turn ends without its structured result", async () => {
    const scripted = await startEve((message) =>
      message.turn === 0
        ? {
            outcome: "failed",
            error: {
              code: "OUTPUT_SCHEMA_NOT_FULFILLED",
              message: "The agent could not produce a result matching the requested schema.",
            },
          }
        : { result: RESULT },
    );

    const result = await session(scripted);

    expect(result).toEqual({ ...RESULT, sessions: ["ses_1"] });
    expect(scripted.sessions).toEqual(["ses_1"]);
    expect(scripted.messages.map((message) => message.message)).toEqual([
      "Review the change.",
      correctionOf(["the turn ended without the structured report: return the complete report"]),
    ]);
  });

  it("asks for the output schema derived from the zod schema, and corrects an answer that does not match it", async () => {
    const scripted = await startEve((message) => ({
      result: message.turn === 0 ? { verdict: "MAYBE" } : RESULT,
    }));

    await session(scripted);

    expect(scripted.messages[0]?.outputSchema).toMatchObject({
      properties: { verdict: { enum: ["PASS", "FAIL"] } },
      additionalProperties: false,
    });
    expect(scripted.messages[1]?.message).toMatch(/^- verdict: /m);
  });

  it("sends the agent's own check problems back to the same session, and fails after two corrections", async () => {
    const scripted = await startEve(() => ({ result: RESULT }));

    const failure = await session(scripted, attemptInput(), scripted.keyFile, {
      check: () => ["read the diff of src/payments.ts"],
    }).catch((error: unknown) => error);

    expect(scripted.sessions).toEqual(["ses_1"]);
    expect(scripted.messages.map((message) => message.sessionId)).toEqual([
      "ses_1",
      "ses_1",
      "ses_1",
    ]);
    expect(scripted.messages[1]?.message).toBe(correctionOf(["read the diff of src/payments.ts"]));
    expect(failure).not.toBeInstanceOf(AnalysisError);
    expect(String(failure)).toMatch(
      /report rejected after 2 corrections: read the diff of src\/payments.ts/,
    );
  });

  it("fails the attempt at once, sending no correction, when the contract refuses what code made", async () => {
    const scripted = await startEve(() => ({ result: RESULT }));

    const failure = await session(scripted, attemptInput(), scripted.keyFile, {
      bind: () => z.object({ sessions: z.array(z.string()).max(0) }).parse({ sessions: ["x"] }),
    }).catch((error: unknown) => error);

    expect(scripted.messages).toHaveLength(1);
    expect(failure).not.toBeInstanceOf(AnalysisError);
    expect(String(failure)).toMatch(/report refused by its contract: sessions: /);
  });

  it("fails when the Eve turn does not complete, naming its session but not the provider's words", async () => {
    const scripted = await startEve(() => ({
      outcome: "failed",
      error: { code: "model_error", message: "upstream 502" },
    }));

    const failure = await session(scripted).catch((error: unknown) => error);

    expect(String(failure)).toMatch(/ses_1.*failed.*model_error/);
    expect(String(failure)).not.toContain("upstream 502");
    expect(failure).not.toBeInstanceOf(AnalysisError);
  });

  it("classifies a model provider login failure as auth, not as something to retry", async () => {
    const scripted = await startEve(() => ({
      outcome: "failed",
      error: { code: "model_call_failed", message: "401 Unauthorized: invalid api key" },
    }));

    const failure = await session(scripted).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(AnalysisError);
    expect(failure).toMatchObject({ kind: "auth" });
    expect(String(failure)).not.toContain("invalid api key");
  });

  it("classifies an operator key Eve refuses as a configuration failure, without echoing it", async () => {
    const scripted = await startEve(() => ({ result: RESULT }));
    const stale = join(mkdtempSync(join(tmpdir(), "eve-key-")), "eve-key");
    writeFileSync(stale, "stale-operator-key\n");

    const failure = await session(scripted, attemptInput(), stale).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(AnalysisError);
    expect(failure).toMatchObject({ kind: "config" });
    expect(String(failure)).not.toContain("stale-operator-key");
    expect(scripted.sessions).toEqual([]);
  });

  it("cancels the Eve turn when the attempt becomes obsolete, but not when the agent only stops", async () => {
    const scripted = await startEve(() => ({ result: RESULT }), { hang: true });
    const run = async (why: "claim-lost" | "stopping", attemptId: string) => {
      const abort = new AbortController();
      const recorded: string[] = [];
      const running = session(
        scripted,
        attemptInput({
          attemptId,
          signal: abort.signal,
          recordSession: (id) => recorded.push(id),
        }),
      ).catch(() => {});
      await expect.poll(() => recorded.length).toBe(1);
      abort.abort(new AttemptStopped(why, why));
      await running;
      return recorded[0];
    };

    const paused = await run("stopping", "review-820-e1-a1");
    const obsolete = await run("claim-lost", "review-819-e1-a1");

    await expect.poll(() => scripted.requests).toContain(`POST /eve/v1/session/${obsolete}/cancel`);
    expect(scripted.requests).not.toContain(`POST /eve/v1/session/${paused}/cancel`);
  });
});
