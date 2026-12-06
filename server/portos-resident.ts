/** Dedicated PortOS authentication. Never add these credentials to the legacy/MCPL token registry. */
import { createHash, timingSafeEqual } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { join } from "node:path";
import { WORLDS_DIR } from "./config.ts";
import { WORLD_NAME_RE } from "./limits.ts";

const path = join(WORLDS_DIR, ".portos-resident.json");
const CAP = 1024;
const currentToken = /^portos-resident-1\.[a-f0-9]{64}$/;
export { isPortosResidentToken } from "../mcpl/token-registry.ts";

type Resident = { v: 1; world: string; id: string; name: string; sha256: string };

function record(): Resident | null {
  let fd: number | undefined;
  try {
    const entry = lstatSync(path);
    if (!entry.isFile() || entry.size > CAP) return null;
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0));
    const stat = fstatSync(fd);
    if (!stat.isFile() || entry.ino !== stat.ino || entry.dev !== stat.dev || stat.size > CAP) return null;
    // Private regular file from the local operator; don't accept a syndicated/symlinked file.
    if (process.platform !== "win32" && ((stat.mode & 0o077) || stat.uid !== process.getuid?.())) return null;
    const bytes = Buffer.alloc(CAP + 1);
    const length = readSync(fd, bytes, 0, bytes.length, 0);
    if (length !== stat.size) return null;
    const value = JSON.parse(bytes.toString("utf8", 0, length));
    if (!value || value.v !== 1 || typeof value.world !== "string" || !WORLD_NAME_RE.test(value.world)
      || typeof value.id !== "string" || !/^[a-f0-9]{32}$/.test(value.id)
      || typeof value.name !== "string" || !/^[a-z][a-z0-9 _-]{0,31}$/i.test(value.name)
      || typeof value.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(value.sha256)) return null;
    return value;
  } catch {
    // Credential and file parse failures are deliberately indistinguishable on the wire and never logged here.
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function portosResidentAccount(token: string, world: string): { account: string; name: string } | null {
  if (!currentToken.test(token)) return null;
  const resident = record();
  if (!resident || resident.world !== world) return null;
  const digest = createHash("sha256").update(token).digest();
  if (!timingSafeEqual(Buffer.from(resident.sha256, "hex"), digest)) return null;
  // The slash cannot occur in a legacy enrollment id. The random identity id
  // is not derived from the secret; rotating a key keeps any explicit grant.
  return { account: `agent:token:portos-resident/${resident.id}`, name: resident.name };
}

/** The caller must already know the expected on-disk root. No path is returned. */
export async function portosResidentRootMatches(expected: string): Promise<boolean> {
  if (!/^[a-f0-9]{64}$/.test(expected)) return false;
  // Bun Windows realpathSync preserves caller spelling (including aliases and
  // casing); async realpath resolves the on-disk name used by PortOS.
  try { return createHash("sha256").update(await realpath(WORLDS_DIR)).digest("hex") === expected; }
  catch { return false; }
}
