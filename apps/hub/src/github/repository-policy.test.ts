import { describe, expect, it } from "vitest";
import { gitHubConfig } from "./github-config.ts";
import { isRepositoryEnabled, parseAllowedRepositories } from "./repository-policy.ts";

describe("which repositories the factory works on", () => {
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
});

describe("the hub's GitHub settings", () => {
  const settings = {
    GITHUB_ALLOWED_REPOSITORIES: "access-time/*,  other/repo",
    GITHUB_WEBHOOK_SECRET: "secret",
    GITHUB_APP_ID: "1",
    GITHUB_APP_PRIVATE_KEY: "line one\\nline two",
  };

  it("reads mixed repository entries, the key's escaped newlines and GitHub's API by default", () => {
    expect(gitHubConfig(settings)).toEqual({
      appId: "1",
      privateKey: "line one\nline two",
      webhookSecret: "secret",
      allowedRepositories: ["access-time/*", "other/repo"],
      apiUrl: "https://api.github.com",
    });
  });

  it("takes GITHUB_API_URL without its trailing slash", () => {
    expect(gitHubConfig({ ...settings, GITHUB_API_URL: "http://127.0.0.1:9000/" }).apiUrl).toBe(
      "http://127.0.0.1:9000",
    );
  });

  it("names an unusable GITHUB_API_URL without its value", () => {
    expect(() => gitHubConfig({ ...settings, GITHUB_API_URL: "ftp://secret-host" })).toThrow(
      /^GITHUB_API_URL is not an http or https URL$/,
    );
  });
});
