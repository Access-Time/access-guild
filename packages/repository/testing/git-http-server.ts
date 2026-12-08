import { execFileSync, spawn } from "node:child_process";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createTlsServer } from "node:https";
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";

export interface GitHttpServer {
  url: string;
  tokens: Set<string>;
  authorizations: string[];
  requests: number;
  outage: number | null;
  close(): Promise<void>;
}

export interface GitHttpServerOptions {
  tls?: { key: string; cert: string };
  host?: string;
}

export async function startGitHttpServer(
  gitDir: string,
  options: GitHttpServerOptions = {},
): Promise<GitHttpServer> {
  const backend = join(execFileSync("git", ["--exec-path"]).toString().trim(), "git-http-backend");
  const projectRoot = dirname(gitDir);
  const name = gitDir.slice(projectRoot.length + 1);
  execFileSync("git", [`--git-dir=${gitDir}`, "config", "uploadpack.allowAnySHA1InWant", "true"]);
  execFileSync("git", [`--git-dir=${gitDir}`, "config", "http.receivepack", "false"]);
  const state = {
    tokens: new Set<string>(),
    authorizations: [] as string[],
    requests: 0,
    outage: null as number | null,
  };

  const handle = (req: IncomingMessage, res: ServerResponse) => {
    state.requests++;
    if (state.outage !== null) {
      res.writeHead(state.outage);
      res.end();
      return;
    }
    const authorization = req.headers.authorization ?? "";
    state.authorizations.push(authorization);
    const [, encoded = ""] = authorization.match(/^Basic (.+)$/) ?? [];
    const [user, token = ""] = Buffer.from(encoded, "base64").toString().split(":");
    if (user !== "x-access-token" || !state.tokens.has(token)) {
      res.writeHead(401, { "www-authenticate": 'Basic realm="GitHub"' });
      res.end();
      return;
    }
    const url = new URL(req.url ?? "/", "http://git.test");
    const child = spawn(backend, [], {
      env: {
        PATH: process.env.PATH,
        GIT_PROJECT_ROOT: projectRoot,
        GIT_HTTP_EXPORT_ALL: "1",
        PATH_INFO: url.pathname,
        QUERY_STRING: url.search.replace(/^\?/, ""),
        REQUEST_METHOD: req.method ?? "GET",
        CONTENT_TYPE: req.headers["content-type"] ?? "",
        GIT_PROTOCOL: String(req.headers["git-protocol"] ?? ""),
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        REMOTE_USER: "x-access-token",
        ...(req.headers["content-encoding"]
          ? { HTTP_CONTENT_ENCODING: String(req.headers["content-encoding"]) }
          : {}),
      },
    });
    req.pipe(child.stdin);
    let head = Buffer.alloc(0);
    let headersDone = false;
    child.stdout.on("data", (chunk: Buffer) => {
      if (headersDone) {
        res.write(chunk);
        return;
      }
      head = Buffer.concat([head, chunk]);
      const end = head.indexOf("\r\n\r\n");
      if (end === -1) return;
      headersDone = true;
      let status = 200;
      for (const line of head.subarray(0, end).toString().split("\r\n")) {
        const [key = "", ...value] = line.split(":");
        if (key.toLowerCase() === "status") status = Number(value.join(":").trim().split(" ")[0]);
        else res.setHeader(key, value.join(":").trim());
      }
      res.statusCode = status;
      res.write(head.subarray(end + 4));
    });
    child.on("close", () => res.end());
  };
  const server: Server = options.tls ? createTlsServer(options.tls, handle) : createServer(handle);
  const host = options.host ?? "127.0.0.1";
  await new Promise<void>((resolve) => server.listen(0, host, resolve));
  const port = (server.address() as AddressInfo).port;
  const scheme = options.tls ? "https" : "http";
  return {
    url: `${scheme}://127.0.0.1:${port}/${name}`,
    get tokens() {
      return state.tokens;
    },
    get authorizations() {
      return state.authorizations;
    },
    get requests() {
      return state.requests;
    },
    get outage() {
      return state.outage;
    },
    set outage(status) {
      state.outage = status;
    },
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}
