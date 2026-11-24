import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseReviewReport, REVIEW_REPORT_SCHEMA } from "@access-guild/contracts/review-report";
import { afterEach, describe, expect, it } from "vitest";
import { eveSessions } from "./eve-session.ts";
import { placeholderAnalysis } from "./placeholder-analysis.ts";
import { AttemptStopped, ReviewAnalysisError, ReviewSessionUnavailable } from "./review-worker.ts";
import { reviewRequest } from "./test-support/local-board.ts";

const OPERATOR_KEY = "operator-key-for-tests";

interface Started {
  authorization: string | undefined;
  body: { message: string; clientContext?: { attempt?: string } };
}

let server: Server | undefined;
afterEach(
  () => new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve())),
);

/**
 * A stand-in for Eve's HTTP API: one fresh session per POST, a scripted turn on its stream.
 * `existing` sessions were started before (by an interrupted attempt); any other unknown session
 * is gone. With `hang`, turns never settle while the stream is read.
 */
async function startEve(
  outcome: "completed" | "failed",
  error?: { code: string; message: string },
  options: { existing?: string[]; hang?: boolean } = {},
): Promise<{ url: string; started: Started[]; requests: string[] }> {
  const started: Started[] = [];
  const requests: string[] = [];
  const known = new Set(options.existing ?? []);
  server = createServer(async (req, res) => {
    if (req.headers.authorization !== `Bearer ${OPERATOR_KEY}`) {
      res.writeHead(401).end();
      return;
    }
    requests.push(`${req.method} ${req.url}`);
    if (req.method === "POST" && req.url === "/eve/v1/session") {
      let body = "";
      for await (const chunk of req) body += chunk;
      started.push({ authorization: req.headers.authorization, body: JSON.parse(body) });
      known.add(`ses_${started.length}`);
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ sessionId: `ses_${started.length}` }));
      return;
    }
    const session = /^\/eve\/v1\/session\/([^/?]+)/.exec(req.url ?? "")?.[1] ?? "";
    if (req.method === "POST") {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (!known.has(session)) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, code: "session_not_found" }));
      return;
    }
    if (options.hang) {
      res.setHeader("content-type", "application/x-ndjson");
      res.write(`${JSON.stringify({ facts: [{ type: "model.started", data: {} }] })}\n`);
      return;
    }
    const facts = [
      { type: "model.started", data: { modelId: "local-proxy/gpt-6.1-sol" } },
      { type: "content.completed", data: { kind: "text", phase: "reply", value: "acme/web#2" } },
      { type: "turn.settled", data: { outcome, ...(error ? { error } : {}) } },
    ];
    res.setHeader("content-type", "application/x-ndjson");
    res.end(`${facts.map((fact) => JSON.stringify({ facts: [fact] })).join("\n")}\n`);
  });
  await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${((server as Server).address() as AddressInfo).port}`,
    started,
    requests,
  };
}

function operatorKeyFile(key = OPERATOR_KEY): string {
  const file = join(mkdtempSync(join(tmpdir(), "eve-key-")), "eve-key");
  writeFileSync(file, `${key}\n`);
  return file;
}

const attempt = (taskId: string, sessions: string[] = []) => ({
  request: reviewRequest(),
  taskId,
  attemptId: `review-${taskId}-e1-a1`,
  signal: new AbortController().signal,
  recordSession: (sessionId: string) => sessions.push(sessionId),
});

describe("placeholder review analysis (until the real general review replaces it)", () => {
  it("runs a fresh Eve session tagged with the attempt and reports INCOMPLETE honestly", async () => {
    const eve = await startEve("completed");
    const analyze = placeholderAnalysis(
      eveSessions({ baseUrl: eve.url, keyFile: operatorKeyFile() }),
    );
    const request = reviewRequest();

    const recorded: string[] = [];
    const result = await analyze({
      request,
      taskId: "812",
      attemptId: "review-812-e1",
      signal: new AbortController().signal,
      recordSession: (sessionId) => recorded.push(sessionId),
    });

    expect(eve.started).toHaveLength(1);
    expect(eve.started[0]?.body.clientContext?.attempt).toBe("review-812-e1");
    expect(eve.started[0]?.body.message).toContain(request.pullRequest.head.sha);
    expect(result.sessions).toEqual(["ses_1"]);
    expect(recorded).toEqual(["ses_1"]);
    expect(result.verdict).toBe("INCOMPLETE");
    expect(result.coverage).toEqual({ standards: "not-performed", spec: "not-performed" });
    expect(result.findings).toEqual([]);
    expect(result.limitations.join(" ")).toMatch(/not inspected/);
    // Contract-valid once the lifecycle binds it to the task and snapshot.
    expect(() =>
      parseReviewReport({
        schema: REVIEW_REPORT_SCHEMA,
        binding: {
          taskId: "812",
          attemptId: "review-812-e1",
          requestId: request.requestId,
          repository: { id: 1, fullName: "acme/web" },
          pullRequest: {
            number: request.pullRequest.number,
            headSha: request.pullRequest.head.sha,
            baseSha: request.pullRequest.base.sha,
          },
        },
        ...result,
      }),
    ).not.toThrow();
  });

  it("fails rather than reporting when the Eve turn does not complete, naming its session", async () => {
    const eve = await startEve("failed", { code: "model_error", message: "upstream 502" });
    const analyze = placeholderAnalysis(
      eveSessions({ baseUrl: eve.url, keyFile: operatorKeyFile() }),
    );
    const sessions: string[] = [];

    const failure = await analyze(attempt("813", sessions)).catch((error: unknown) => error);

    // The code and session lead to local evidence; Board text never carries provider messages.
    expect(String(failure)).toMatch(/ses_1.*failed.*model_error/);
    expect(String(failure)).not.toContain("upstream 502");
    expect(failure).not.toBeInstanceOf(ReviewAnalysisError);
    expect(sessions).toEqual(["ses_1"]);
  });

  it("classifies a model provider login failure as auth, not as something to retry", async () => {
    const eve = await startEve("failed", {
      code: "model_call_failed",
      message: "401 Unauthorized: invalid api key",
    });
    const analyze = placeholderAnalysis(
      eveSessions({ baseUrl: eve.url, keyFile: operatorKeyFile() }),
    );

    const failure = await analyze(attempt("814")).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(ReviewAnalysisError);
    expect(failure).toMatchObject({ kind: "auth" });
    expect(String(failure)).toMatch(/ses_1/);
    expect(String(failure)).not.toContain("invalid api key");
  });

  it("classifies an operator key Eve refuses as a configuration failure, without echoing it", async () => {
    const eve = await startEve("completed");
    const analyze = placeholderAnalysis(
      eveSessions({ baseUrl: eve.url, keyFile: operatorKeyFile("stale-operator-key") }),
    );

    const failure = await analyze(attempt("815")).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(ReviewAnalysisError);
    expect(failure).toMatchObject({ kind: "config" });
    expect(String(failure)).toMatch(/operator key/i);
    expect(String(failure)).not.toContain("stale-operator-key");
    expect(eve.started).toHaveLength(0);
  });

  it("classifies a missing operator key file as a configuration failure", async () => {
    const eve = await startEve("completed");
    const analyze = placeholderAnalysis(
      eveSessions({ baseUrl: eve.url, keyFile: join(tmpdir(), "no-such-dir", "eve-key") }),
    );

    const failure = await analyze(attempt("816")).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(ReviewAnalysisError);
    expect(failure).toMatchObject({ kind: "config" });
  });
});

describe("placeholder analysis recovering an interrupted attempt", () => {
  it("reattaches to the attempt's recorded session instead of starting another model turn", async () => {
    const eve = await startEve("completed", undefined, { existing: ["ses_interrupted"] });
    const analyze = placeholderAnalysis(
      eveSessions({ baseUrl: eve.url, keyFile: operatorKeyFile() }),
    );

    const result = await analyze({
      ...attempt("817"),
      resume: { sessions: ["ses_interrupted"] },
    });

    expect(eve.started).toHaveLength(0);
    expect(eve.requests).toEqual([
      expect.stringMatching(/^GET \/eve\/v1\/session\/ses_interrupted\/stream/),
    ]);
    expect(result.sessions).toEqual(["ses_interrupted"]);
    expect(result.verdict).toBe("INCOMPLETE");
  });

  it("says the session is unavailable, without starting one, when Eve no longer has it", async () => {
    const eve = await startEve("completed");
    const analyze = placeholderAnalysis(
      eveSessions({ baseUrl: eve.url, keyFile: operatorKeyFile() }),
    );

    const failure = await analyze({ ...attempt("818"), resume: { sessions: ["ses_gone"] } }).catch(
      (error: unknown) => error,
    );

    expect(failure).toBeInstanceOf(ReviewSessionUnavailable);
    expect(String(failure)).toMatch(/ses_gone/);
    expect(eve.started).toHaveLength(0);
  });

  it("cancels the Eve turn when the attempt becomes obsolete, but not when the reviewer only stops", async () => {
    const eve = await startEve("completed", undefined, { hang: true });
    const analyze = placeholderAnalysis(
      eveSessions({ baseUrl: eve.url, keyFile: operatorKeyFile() }),
    );
    const run = async (why: "claim-lost" | "stopping", taskId: string) => {
      const abort = new AbortController();
      const sessions: string[] = [];
      const analysis = analyze({ ...attempt(taskId, sessions), signal: abort.signal }).catch(
        () => {},
      );
      while (sessions.length === 0) await new Promise((resolve) => setTimeout(resolve, 10));
      abort.abort(new AttemptStopped(why, why));
      await analysis;
      await new Promise((resolve) => setTimeout(resolve, 50));
      return sessions[0];
    };

    const obsolete = await run("claim-lost", "819");
    const paused = await run("stopping", "820");

    expect(eve.requests).toContain(`POST /eve/v1/session/${obsolete}/cancel`);
    expect(eve.requests).not.toContain(`POST /eve/v1/session/${paused}/cancel`);
  });
});
