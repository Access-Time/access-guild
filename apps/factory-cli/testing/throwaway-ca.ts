import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { isIP } from "node:net";
import { join } from "node:path";

export interface ThrowawayCa {
  caFile: string;
  serverKey: string;
  serverCert: string;
}

const CA_CONFIG = `[req]
distinguished_name = dn
[dn]
[v3_ca]
basicConstraints = critical, CA:TRUE
keyUsage = critical, keyCertSign, cRLSign
subjectKeyIdentifier = hash
`;

export function makeThrowawayCa(dir: string, names: readonly string[]): ThrowawayCa {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = (name: string) => join(dir, name);
  const openssl = (...args: string[]) =>
    execFileSync("openssl", args, { cwd: dir, stdio: ["ignore", "pipe", "pipe"] });
  writeFileSync(path("ca.cnf"), CA_CONFIG);
  const altNames = names.map((name) => (isIP(name) ? `IP:${name}` : `DNS:${name}`)).join(",");
  writeFileSync(
    path("server.ext"),
    `subjectAltName = ${altNames}\nbasicConstraints = CA:FALSE\nkeyUsage = digitalSignature, keyEncipherment\nextendedKeyUsage = serverAuth\n`,
  );
  openssl("genrsa", "-out", "ca.key", "2048");
  openssl(
    "req",
    "-x509",
    "-new",
    "-key",
    "ca.key",
    "-subj",
    "/CN=access-guild local acceptance CA",
    "-days",
    "1",
    "-config",
    "ca.cnf",
    "-extensions",
    "v3_ca",
    "-out",
    "ca.crt",
  );
  openssl("genrsa", "-out", "server.key", "2048");
  openssl("req", "-new", "-key", "server.key", "-subj", `/CN=${names[0]}`, "-out", "server.csr");
  openssl(
    "x509",
    "-req",
    "-in",
    "server.csr",
    "-CA",
    "ca.crt",
    "-CAkey",
    "ca.key",
    "-CAcreateserial",
    "-days",
    "1",
    "-extfile",
    "server.ext",
    "-out",
    "server.crt",
  );
  return {
    caFile: path("ca.crt"),
    serverKey: readFileSync(path("server.key"), "utf8"),
    serverCert: readFileSync(path("server.crt"), "utf8"),
  };
}
