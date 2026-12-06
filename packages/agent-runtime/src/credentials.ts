import { readFileSync } from "node:fs";

export function readCredential(file: string, label: string): string {
  let value: string;
  try {
    value = readFileSync(file, "utf8").trim();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "unknown";
    throw new Error(`${label} is unreadable (${code}); run credential bootstrap.`);
  }
  if (value.length === 0) throw new Error(`${label} is empty; run credential bootstrap.`);
  return value;
}

export function operatorKeyLabel(agent: string): string {
  return `${agent.charAt(0).toUpperCase()}${agent.slice(1)} operator key`;
}

export function agentSecretFiles(agent: string) {
  return {
    modelKey: `/run/secrets/${agent}_model_key`,
    operatorKey: `/run/secrets/${agent}_eve_key`,
    agentKey: `/run/secrets/${agent}_agent_key`,
    machineKey: `/run/secrets/${agent}_machine_key`,
  };
}
