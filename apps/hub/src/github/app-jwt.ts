import { createPrivateKey, type KeyObject, sign } from "node:crypto";
import { type AppJwtSigner, GitHubAppRejected } from "./github-app.ts";

const b64url = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");

export function appJwtSigner(
  appId: string,
  privateKey: string,
  now: () => number = Date.now,
): AppJwtSigner {
  let key: KeyObject | undefined;
  return () => {
    try {
      key ??= createPrivateKey(privateKey);
    } catch {
      throw new GitHubAppRejected("GITHUB_APP_PRIVATE_KEY is not a usable PEM private key.");
    }
    const seconds = Math.floor(now() / 1000);
    const unsigned = `${b64url({ alg: "RS256", typ: "JWT" })}.${b64url({ iat: seconds - 60, exp: seconds + 540, iss: appId })}`;
    return `${unsigned}.${sign("RSA-SHA256", Buffer.from(unsigned), key).toString("base64url")}`;
  };
}
