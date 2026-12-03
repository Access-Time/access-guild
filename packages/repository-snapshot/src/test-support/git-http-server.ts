import { execFileSync, spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";

/**
 * GitHub's smart-HTTP git transport, played by `git http-backend` behind HTTP Basic auth with an
 * installation token as GitHub accepts it (`x-access-token:<token>`). Tests change which tokens
 * it accepts to expire or revoke a capability.
 */
export interface GitHttpServer {
  /** Clone URL of the served repository. */
  url: string;
  /** Tokens it accepts; anything else answers 401. */
  tokens: Set<string>;
  /** Authorization headers it received, so tests can check how credentials travelled. */
  authorizations: string[];
  requests: number;
  close(): Promise<void>;
}

export async function startGitHttpServer(gitDir: string): Promise<GitHttpServer> {
  const backend = join(execFileSync("git", ["--exec-path"]).toString().trim(), "git-http-backend");
  const projectRoot = dirname(gitDir);
  const name = gitDir.slice(projectRoot.length + 1);
  // GitHub lets a fetch name any commit it has by SHA, such as a force-pushed PR head.
  execFileSync("git", [`--git-dir=${gitDir}`, "config", "uploadpack.allowAnySHA1InWant", "true"]);
  execFileSync("git", [`--git-dir=${gitDir}`, "config", "http.receivepack", "false"]);
  const state = { tokens: new Set<string>(), authorizations: [] as string[], requests: 0 };

  const server: Server = createServer((req, res) => {
    state.requests++;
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
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}/${name}`,
    get tokens() {
      return state.tokens;
    },
    get authorizations() {
      return state.authorizations;
    },
    get requests() {
      return state.requests;
    },
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}
