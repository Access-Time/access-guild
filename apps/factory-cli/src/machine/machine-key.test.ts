import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { HubRefusal } from "../hub/hub-client.ts";
import { storeMachineKey, type Whoami } from "./machine-key.ts";
import { hasMachineKey } from "./state.ts";

const KEY = `agm_${"A".repeat(43)}`;
const NEXT_KEY = `agm_${"B".repeat(42)}-`;
const HUB_URL = "https://happy-otter-123.convex.cloud";

let stateDir: string;

beforeEach(() => {
  stateDir = join(mkdtempSync(join(tmpdir(), "factory-machine-key-")), ".state");
  mkdirSync(stateDir, { mode: 0o700 });
});

const keyFile = (role = "reviewer") => join(stateDir, role, "machine-key");
const mode = (path: string) => statSync(path).mode & 0o777;

function hub(answers: Record<string, Awaited<ReturnType<Whoami>> | Error>) {
  const asked: { hubUrl: string; machineKey: string }[] = [];
  const whoami: Whoami = async (hubUrl, machineKey) => {
    asked.push({ hubUrl, machineKey });
    const answer = answers[machineKey];
    if (answer === undefined) throw new HubRefusal("key-refused", "unknown machine key");
    if (answer instanceof Error) throw answer;
    return answer;
  };
  return { whoami, asked };
}

describe("pnpm factory machine-key", () => {
  it("stores the role's machine key with mode 0400 in its own file", async () => {
    const stored = await storeMachineKey({ stateDir, role: "reviewer", key: `${KEY}\n` });

    expect(stored.path).toBe(keyFile());
    expect(readFileSync(keyFile(), "utf8")).toBe(`${KEY}\n`);
    expect(mode(keyFile())).toBe(0o400);
    expect(mode(join(stateDir, "reviewer"))).toBe(0o700);
    expect(hasMachineKey(stateDir, "reviewer")).toBe(true);
    expect(hasMachineKey(stateDir, "explainer")).toBe(false);
  });

  it.each([
    ["an empty answer", ""],
    ["a key without the agm_ form", "sk_live_0123456789"],
    ["a key that is too short", "agm_short"],
    ["two keys", `${KEY} ${NEXT_KEY}`],
  ])("refuses %s, naming the role but never the value", async (_, key) => {
    const store = storeMachineKey({ stateDir, role: "explainer", key });

    await expect(store).rejects.toThrow(/explainer machine key.*agm_/);
    await store.catch((error: Error) => {
      if (key.length > 0) expect(error.message).not.toContain(key);
    });
    expect(existsSync(keyFile("explainer"))).toBe(false);
  });

  it("replaces a stored key atomically, leaving no temporary file", async () => {
    await storeMachineKey({ stateDir, role: "reviewer", key: KEY });

    await storeMachineKey({ stateDir, role: "reviewer", key: NEXT_KEY });

    expect(readFileSync(keyFile(), "utf8")).toBe(`${NEXT_KEY}\n`);
    expect(mode(keyFile())).toBe(0o400);
    expect(readdirSync(join(stateDir, "reviewer"))).toEqual(["machine-key"]);
  });

  it("keeps the stored key when the new one is refused", async () => {
    await storeMachineKey({ stateDir, role: "reviewer", key: KEY });

    await expect(storeMachineKey({ stateDir, role: "reviewer", key: "nope" })).rejects.toThrow();

    expect(readFileSync(keyFile(), "utf8")).toBe(`${KEY}\n`);
  });

  it("checks the key with whoami at HUB_URL and names the machine the hub knows", async () => {
    const { whoami, asked } = hub({ [KEY]: { machine: "laptop", role: "reviewer" } });

    const stored = await storeMachineKey({
      stateDir,
      role: "reviewer",
      key: KEY,
      hub: { url: HUB_URL, whoami },
    });

    expect(asked).toEqual([{ hubUrl: HUB_URL, machineKey: KEY }]);
    expect(stored.machine).toBe("laptop");
    expect(readFileSync(keyFile(), "utf8")).toBe(`${KEY}\n`);
  });

  it("refuses another role's key and keeps the file as it was", async () => {
    const { whoami } = hub({ [NEXT_KEY]: { machine: "laptop", role: "explainer" } });
    await storeMachineKey({ stateDir, role: "reviewer", key: KEY });

    const store = storeMachineKey({
      stateDir,
      role: "reviewer",
      key: NEXT_KEY,
      hub: { url: HUB_URL, whoami },
    });

    await expect(store).rejects.toThrow(
      /machine key of the explainer on laptop.*not the reviewer.*Convex dashboard/s,
    );
    expect(readFileSync(keyFile(), "utf8")).toBe(`${KEY}\n`);
  });

  it("refuses a key the hub refuses, with the hub's reason and no key value", async () => {
    const { whoami } = hub({});

    const store = storeMachineKey({
      stateDir,
      role: "reviewer",
      key: KEY,
      hub: { url: HUB_URL, whoami },
    });

    await expect(store).rejects.toThrow(/hub refuses the reviewer machine key.*unknown/);
    await store.catch((error: Error) => expect(error.message).not.toContain(KEY));
    expect(existsSync(keyFile())).toBe(false);
  });

  it("counts an empty placeholder file as no machine key", () => {
    mkdirSync(join(stateDir, "reviewer"), { mode: 0o700 });
    writeFileSync(keyFile(), "", { mode: 0o400 });

    expect(hasMachineKey(stateDir, "reviewer")).toBe(false);
  });
});
