import type { IncomingMessage, ServerResponse } from "node:http";

/**
 * Serves a Web `Request -> Response` handler through Node's `(req, res)` signature, which the
 * Vercel Node launcher calls with request helpers disabled: the body arrives as the exact bytes
 * GitHub sent, so signatures are verified over them.
 */
export function toNodeHandler(
  handler: (request: Request) => Promise<Response>,
): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  return async (req, res) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const headers = new Headers();
      for (const [name, value] of Object.entries(req.headers)) {
        if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(", ") : value);
      }
      const method = req.method ?? "GET";
      const request = new Request(`https://${req.headers.host ?? "localhost"}${req.url ?? "/"}`, {
        method,
        headers,
        ...(method === "GET" || method === "HEAD" ? {} : { body: Buffer.concat(chunks) }),
      });
      const response = await handler(request);
      res.statusCode = response.status;
      response.headers.forEach((value, name) => {
        res.setHeader(name, value);
      });
      res.end(Buffer.from(await response.arrayBuffer()));
    } catch (error) {
      // Only the error's class: raw errors can carry request bodies or headers.
      console.error(
        JSON.stringify({ outcome: "failed", reason: "unhandled", error: (error as Error)?.name }),
      );
      if (!res.headersSent) res.statusCode = 500;
      res.end();
    }
  };
}
