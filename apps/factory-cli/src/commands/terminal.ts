import { createInterface } from "node:readline/promises";
import type { SetupPrompt } from "../machine/setup.ts";

export type SecretInput = NodeJS.ReadableStream & {
  isTTY?: boolean;
  setRawMode?: (mode: boolean) => unknown;
};

export interface SecretStreams {
  input?: SecretInput;
  output?: NodeJS.WritableStream;
}

const ENTER = new Set(["\r", "\n", "\u0004"]);
const CTRL_C = "\u0003";
const ERASE = new Set(["\u007f", "\b"]);

export async function readSecret(
  question: string,
  { input = process.stdin, output = process.stderr }: SecretStreams = {},
): Promise<string> {
  const setRawMode = input.setRawMode?.bind(input);
  if (!input.isTTY || !setRawMode) return (await allOf(input)).trim();
  output.write(`${question} `);
  setRawMode(true);
  input.resume();
  return new Promise((resolve, reject) => {
    let typed = "";
    const finish = (error?: Error) => {
      input.removeListener("data", onData);
      setRawMode(false);
      input.pause();
      output.write("\n");
      if (error) reject(error);
      else resolve(typed.trim());
    };
    const onData = (chunk: Buffer | string) => {
      for (const character of chunk.toString()) {
        if (ENTER.has(character)) return finish();
        if (character === CTRL_C) return finish(new Error("Canceled; nothing was stored."));
        typed = ERASE.has(character) ? typed.slice(0, -1) : typed + character;
      }
    };
    input.on("data", onData);
  });
}

async function allOf(input: NodeJS.ReadableStream): Promise<string> {
  let text = "";
  for await (const chunk of input) text += chunk.toString();
  return text;
}

export function terminalPrompt(): SetupPrompt {
  const interactive = process.stdin.isTTY === true;
  const line = async (question: string) => {
    const terminal = createInterface({ input: process.stdin, output: process.stdout });
    try {
      return (await terminal.question(`${question} `)).trim();
    } finally {
      terminal.close();
    }
  };
  const noTerminal = (question: string, flag: string | undefined) =>
    new Error(`${question} No terminal to ask on; pass ${flag ?? "the value"}.`);
  return {
    async ask(question, { fallback, flag } = {}) {
      if (!interactive) {
        if (fallback !== undefined) return fallback;
        throw noTerminal(question, flag);
      }
      return (await line(question)) || fallback || "";
    },
    async confirm(question) {
      if (!interactive) return false;
      return /^(y|yes)?$/i.test(await line(`${question} [Y/n]`));
    },
    async secret(question) {
      if (!interactive) {
        throw new Error(
          `${question} No terminal to ask on; pipe the key into \`pnpm factory machine-key <role>\` instead.`,
        );
      }
      return readSecret(question, { output: process.stdout });
    },
  };
}
