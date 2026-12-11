const WRITE_PERMISSIONS = new Set(["admin", "write"]);

export const WRITE_ACCESS_TOKEN_PERMISSIONS = { pull_requests: "read", metadata: "read" } as const;

export function hasWriteAccess(permission: string): boolean {
  return WRITE_PERMISSIONS.has(permission);
}
