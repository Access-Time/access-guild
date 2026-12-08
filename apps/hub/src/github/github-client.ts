import { appJwtSigner } from "./app-jwt.ts";
import { GitHubApp } from "./github-app.ts";
import type { GitHubConfig } from "./github-config.ts";

export function gitHubApp(config: GitHubConfig, signal: AbortSignal): GitHubApp {
  return new GitHubApp({
    apiUrl: config.apiUrl,
    appJwt: appJwtSigner(config.appId, config.privateKey),
    signal,
    fetch: (input, init) => fetch(input, init),
  });
}
