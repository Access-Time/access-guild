import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { createFixtureRepository } from "@access-guild/repository/testing/fixture-repository";
import {
  type GitHttpServer,
  startGitHttpServer,
} from "@access-guild/repository/testing/git-http-server";
import { afterEach, describe, expect, it } from "vitest";
import { makeThrowawayCa } from "./throwaway-ca.ts";

const dirs: string[] = [];
let git: GitHttpServer | undefined;

afterEach(async () => {
  await git?.close();
  git = undefined;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function lsRemote(url: string, token: string, caFile: string): Promise<string> {
  const basic = Buffer.from(`x-access-token:${token}`).toString("base64");
  const { stdout } = await promisify(execFile)(
    "git",
    ["-c", `http.extraHeader=Authorization: Basic ${basic}`, "ls-remote", url],
    {
      env: {
        PATH: process.env.PATH,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_TERMINAL_PROMPT: "0",
        GIT_SSL_CAINFO: caFile,
      },
      timeout: 20_000,
    },
  );
  return stdout;
}

describe("the git server over HTTPS with a throwaway CA", () => {
  it("serves a clone to a git client that trusts only the throwaway CA", async () => {
    const dir = mkdtempSync(join(tmpdir(), "throwaway-ca-"));
    dirs.push(dir);
    const ca = makeThrowawayCa(dir, ["localhost", "127.0.0.1"]);
    const repo = createFixtureRepository();
    git = await startGitHttpServer(repo.gitDir, {
      tls: { key: ca.serverKey, cert: ca.serverCert },
    });
    git.tokens.add("granted-token");

    expect(git.url.startsWith("https://127.0.0.1:")).toBe(true);
    expect(await lsRemote(git.url, "granted-token", ca.caFile)).toContain(repo.baseSha);
  });

  it("is refused by a git client that does not trust the throwaway CA", async () => {
    const dir = mkdtempSync(join(tmpdir(), "throwaway-ca-"));
    dirs.push(dir);
    const ca = makeThrowawayCa(dir, ["localhost", "127.0.0.1"]);
    const other = makeThrowawayCa(join(dir, "other"), ["localhost"]);
    const repo = createFixtureRepository();
    git = await startGitHttpServer(repo.gitDir, {
      tls: { key: ca.serverKey, cert: ca.serverCert },
    });
    git.tokens.add("granted-token");

    await expect(lsRemote(git.url, "granted-token", other.caFile)).rejects.toThrow();
  });
});
