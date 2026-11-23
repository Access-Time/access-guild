import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { boardCredentialFetch, boardSettings } from "./board-access.ts";

const complete = {
  BOARD_TEAM: "access-time",
  BOARD_REVIEW_CHANNEL: "review",
  BOARD_TRUSTED_PRODUCER: "vercel:project:prj_bridge:production",
};

describe("Board settings of the reviewer", () => {
  it("leaves the worker off when no review channel is configured", () => {
    expect(boardSettings({})).toBeNull();
  });

  it("reads a complete configuration with the reviewer profile by default", () => {
    expect(boardSettings({ ...complete, BOARD_TOKEN_FILE: "/run/secrets/x" })).toEqual({
      team: "access-time",
      channel: "review",
      trustedProducer: "vercel:project:prj_bridge:production",
      profile: "reviewer",
      tokenFile: "/run/secrets/x",
      jobDeadlineMs: 20 * 60_000,
    });
  });

  it("takes the active-job deadline in whole minutes from REVIEW_JOB_DEADLINE_MINUTES", () => {
    const settings = boardSettings({ ...complete, REVIEW_JOB_DEADLINE_MINUTES: "45" });
    expect(settings?.jobDeadlineMs).toBe(45 * 60_000);
  });

  it("refuses an unusable job deadline rather than running unbounded", () => {
    for (const value of ["0", "-5", "ten", "1.5"]) {
      expect(() => boardSettings({ ...complete, REVIEW_JOB_DEADLINE_MINUTES: value })).toThrow(
        /REVIEW_JOB_DEADLINE_MINUTES/,
      );
    }
  });

  it("refuses a partial configuration, naming what is missing", () => {
    expect(() => boardSettings({ BOARD_REVIEW_CHANNEL: "review" })).toThrow(
      /BOARD_TEAM.*BOARD_TRUSTED_PRODUCER/,
    );
  });

  it("refuses a trusted producer given as a handle rather than a principal or actor ID", () => {
    expect(() => boardSettings({ ...complete, BOARD_TRUSTED_PRODUCER: "github-bridge" })).toThrow(
      /principal/,
    );
  });
});

describe("Board credential sent by the reviewer", () => {
  let server: Server | undefined;
  let dir: string | undefined;
  afterEach(async () => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  });

  async function echoAuthorization(): Promise<string> {
    server = createServer((req, res) => res.end(req.headers.authorization ?? ""));
    await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve));
    return `http://127.0.0.1:${((server as Server).address() as AddressInfo).port}/v1/messageboard`;
  }

  it("reads the mounted credential at each request, so a rotated one applies", async () => {
    const url = await echoAuthorization();
    dir = mkdtempSync(join(tmpdir(), "board-credential-"));
    const file = join(dir, "board-token");
    writeFileSync(file, "first-token\n");
    const send = boardCredentialFetch(file);

    expect(await (await send(url, { headers: { "x-board-profile": "reviewer" } })).text()).toBe(
      "Bearer first-token",
    );
    chmodSync(file, 0o600);
    writeFileSync(file, "rotated-token\n");
    expect(await (await send(url)).text()).toBe("Bearer rotated-token");
  });

  it("fails closed, without the value, when the credential is missing or empty", async () => {
    const url = await echoAuthorization();
    dir = mkdtempSync(join(tmpdir(), "board-credential-"));
    const empty = join(dir, "board-token");
    writeFileSync(empty, "\n");

    await expect(boardCredentialFetch(join(dir, "absent"))(url)).rejects.toThrow(
      /Board credential is unreadable/,
    );
    await expect(boardCredentialFetch(empty)(url)).rejects.toThrow(/Board credential is empty/);
  });
});
