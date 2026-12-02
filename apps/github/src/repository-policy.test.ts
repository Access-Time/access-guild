import { describe, expect, it } from "vitest";
import { configFromEnvironment } from "./config.ts";
import { isRepositoryEnabled, parseAllowedRepositories } from "./repository-policy.ts";

describe("which repositories the factory reviews", () => {
  it("enables a single repository by its exact name, ignoring case", () => {
    const allowed = parseAllowedRepositories("acme/web");

    expect(isRepositoryEnabled(allowed, "Acme/Web")).toBe(true);
    expect(isRepositoryEnabled(allowed, "acme/api")).toBe(false);
    expect(isRepositoryEnabled(allowed, "acme/web-old")).toBe(false);
  });

  it("enables every repository of an account with owner/*, and nothing of other accounts", () => {
    const allowed = parseAllowedRepositories("acme/*, partner/one");

    expect(isRepositoryEnabled(allowed, "acme/web")).toBe(true);
    expect(isRepositoryEnabled(allowed, "ACME/anything")).toBe(true);
    expect(isRepositoryEnabled(allowed, "partner/one")).toBe(true);
    expect(isRepositoryEnabled(allowed, "partner/two")).toBe(false);
    // An owner is matched whole: a similarly named account is not the same account.
    expect(isRepositoryEnabled(allowed, "acme-evil/web")).toBe(false);
    expect(isRepositoryEnabled(allowed, "evil-acme/web")).toBe(false);
  });

  it.each([
    ["*/*"],
    ["*"],
    ["acme"],
    ["acme/we*"],
    ["acme/**"],
    ["acme/.*"],
    ["acme/web/extra"],
    [" , "],
  ])("refuses %j as a setting, naming the accepted forms", (value) => {
    expect(() => parseAllowedRepositories(value)).toThrow(
      "GITHUB_ALLOWED_REPOSITORIES must list owner/name or owner/* entries",
    );
  });

  it("reads mixed entries from the bridge's environment", () => {
    const config = configFromEnvironment({
      GITHUB_ALLOWED_REPOSITORIES: "access-time/*,  other/repo",
      GITHUB_WEBHOOK_SECRET: "secret",
      GITHUB_APP_ID: "1",
      GITHUB_APP_PRIVATE_KEY: "key",
      BOARD_REVIEW_CHANNEL: "review",
    });

    expect(config.allowedRepositories).toEqual(["access-time/*", "other/repo"]);
  });
});
