import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

type EveSession = { status: number } | { records: unknown[]; keepOpen?: boolean };

const options: { health?: string; session?: EveSession } = JSON.parse(process.argv[2] ?? "{}");
const session = options.session ?? { status: 404 };
const seen = { sessions: 0, authorizations: [] as (string | null)[] };

const server = createServer((request, response) => {
  if (request.url === "/double/seen") {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(seen));
    return;
  }
  if (request.url === "/eve/v1/health") {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ status: options.health ?? "ready" }));
    return;
  }
  if (request.method === "POST" && request.url === "/eve/v1/session") {
    seen.sessions += 1;
    seen.authorizations.push(request.headers.authorization ?? null);
    if ("status" in session) {
      response.writeHead(session.status).end();
      return;
    }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ sessionId: "ses_1" }));
    return;
  }
  if ("records" in session && request.url === "/eve/v1/session/ses_1/stream") {
    response.writeHead(200, { "content-type": "application/x-ndjson" });
    for (const record of session.records) response.write(`${JSON.stringify(record)}\n`);
    if (!session.keepOpen) response.end();
    return;
  }
  response.writeHead(404).end();
});

server.listen(0, "127.0.0.1", () => {
  console.log(String((server.address() as AddressInfo).port));
});
