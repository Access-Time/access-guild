import { afterEach, describe, expect, it, vi } from "vitest";
import { git } from "./git.ts";

afterEach(() => {
  vi.unstubAllEnvs();
});

const childEnvironment = async () => {
  const { stdout } = await git(["print-env"], { config: { "alias.print-env": "!env" } });
  return stdout.toString();
};

describe("the environment of a git child", () => {
  it("leaves out the hub settings and the machine key file, and keeps the rest", async () => {
    vi.stubEnv("HUB_URL", "https://hub.example.test");
    vi.stubEnv("MACHINE_KEY_FILE", "/run/secrets/reviewer_machine_key");
    vi.stubEnv("MACHINE_KEY", "agm_not_a_real_key");
    vi.stubEnv("BOARD_CHANNEL", "reviews");
    vi.stubEnv("REVIEW_DEADLINE_MINUTES", "20");

    const env = await childEnvironment();

    expect(env).not.toMatch(/^HUB_/m);
    expect(env).not.toMatch(/^MACHINE_KEY/m);
    expect(env).not.toMatch(/^BOARD_/m);
    expect(env).toMatch(/^REVIEW_DEADLINE_MINUTES=20$/m);
  });
});
