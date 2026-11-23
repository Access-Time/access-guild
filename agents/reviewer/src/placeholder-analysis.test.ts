import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseReviewReport, REVIEW_REPORT_SCHEMA } from "@access-guild/contracts/review-report";
import { afterEach, describe, expect, it } from "vitest";
import { eveSessions } from "./eve-session.ts";
import { placeholderAnalysis } from "./placeholder-analysis.ts";
import { ReviewAnalysisError } from "./review-worker.ts";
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

/** A stand-in for Eve's HTTP API: one fresh session per POST, a scripted turn on its stream. */
async function startEve(
  outcome: "completed" | "failed",
  error?: { code: string; message: string },
): Promise<{ url: string; started: Started[] }> {
  const started: Started[] = [];
  server = createServer(async (req, res) => {
    if (req.headers.authorization !== `Bearer ${OPERATOR_KEY}`) {
      res.writeHead(401).end();
      return;
    }
    if (req.method === "POST" && req.url === "/eve/v1/session") {
      let body = "";
      for await (const chunk of req) body += chunk;
      started.push({ authorization: req.headers.authorization, body: JSON.parse(body) });
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ sessionId: `ses_${started.length}` }));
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
  return { url: `http://127.0.0.1:${((server as Server).address() as AddressInfo).port}`, started };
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
