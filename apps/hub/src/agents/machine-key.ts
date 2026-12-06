const MACHINE_KEY_PREFIX = "agm_";
const MACHINE_KEY_BYTES = 32;

export function newMachineKey(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(MACHINE_KEY_BYTES));
  const base64 = btoa(String.fromCharCode(...bytes));
  const base64url = base64.replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
  return `${MACHINE_KEY_PREFIX}${base64url}`;
}

export async function machineKeyHash(machineKey: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(machineKey));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}
