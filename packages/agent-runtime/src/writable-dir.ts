import { readdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const OWNERSHIP_DEPTH = 2;

export function writableDirProblem(
  dir: string,
  uid: number = process.getuid?.() ?? -1,
): string | null {
  const probe = join(dir, `.write-probe-${process.pid}`);
  try {
    writeFileSync(probe, "");
    unlinkSync(probe);
  } catch (error) {
    return `cannot write ${dir} (${(error as NodeJS.ErrnoException).code ?? "unknown error"}); ${OWNERSHIP_FIX}`;
  }
  const foreign = firstPathNotOwnedBy(dir, uid, OWNERSHIP_DEPTH);
  return foreign ? `${foreign} is not owned by this agent's uid ${uid}; ${OWNERSHIP_FIX}` : null;
}

const OWNERSHIP_FIX =
  "the volume was made under another FACTORY_UID. Run `pnpm factory bootstrap` as the user it belongs to, or `pnpm factory down` and remove the volume (`docker volume rm <volume>`; it holds only caches). Then run `pnpm factory up` and `pnpm factory resume`";

function firstPathNotOwnedBy(path: string, uid: number, depth: number): string | undefined {
  let stats: ReturnType<typeof statSync>;
  try {
    stats = statSync(path);
  } catch {
    return path;
  }
  if (stats.uid !== uid) return path;
  if (!stats.isDirectory() || depth === 0) return undefined;
  let entries: string[];
  try {
    entries = readdirSync(path);
  } catch {
    return path;
  }
  for (const entry of entries) {
    const foreign = firstPathNotOwnedBy(join(path, entry), uid, depth - 1);
    if (foreign) return foreign;
  }
  return undefined;
}
