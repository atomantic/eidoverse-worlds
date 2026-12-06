// A local worlds root may have several ordinary writers (the sequencer and its CLI helpers).
// Managed recovery excludes them all. Writers publish before checking the exclusive marker;
// recovery creates that marker before inspecting writers, so neither can slip past the other.
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { mkdirDurable, syncDir } from "./durable.ts";

export const WORLD_ROOT_LEASE = ".world-root-lease";
const localHost = crypto.createHash("sha256").update(os.hostname()).digest("hex").slice(0, 24);
const writerName = /^writer-([0-9a-f]{24})-([1-9][0-9]*)-[0-9a-f]{24}$/;
type Release = () => void;
const writers = new Map<string, { count: number; entry: string }>();
const exclusive = new Set<string>();

export class WorldRootBusy extends Error {
  constructor(reason: string) { super(`Worlds root unavailable: ${reason}`); this.name = "WorldRootBusy"; }
}

function layout(root: string) {
  mkdirDurable(path.resolve(root));
  const dir = path.join(fs.realpathSync(root), WORLD_ROOT_LEASE);
  mkdirDurable(dir);
  if (!fs.lstatSync(dir).isDirectory()) throw new Error("Worlds root lease path is not a directory");
  return { dir, maintenance: path.join(dir, "maintenance") };
}

function present(file: string): boolean {
  try { fs.lstatSync(file); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
}

function once(fn: Release): Release {
  let done = false;
  return () => { if (!done) { fn(); done = true; } };
}

function releaseWriter(dir: string, entry: string) {
  try { fs.rmdirSync(entry); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  writers.delete(dir);
}

process.on("exit", () => {
  for (const [dir, { entry }] of writers) {
    try { releaseWriter(dir, entry); } catch { /* Recovery can recognize dead local writers. */ }
  }
});

export function acquireWorldRootWriter(root: string): Release {
  const { dir, maintenance } = layout(root);
  // Only the recovery process itself can use existing helpers while it owns the marker.
  // No file, environment variable, or user-supplied token can authorize another process.
  if (exclusive.has(dir)) return () => {};
  const own = writers.get(dir);
  if (own) {
    ++own.count;
    return once(() => { if (--own.count === 0) releaseWriter(dir, own.entry); });
  }
  const entry = path.join(dir, `writer-${localHost}-${process.pid}-${crypto.randomBytes(12).toString("hex")}`);
  fs.mkdirSync(entry, { mode: 0o700 });
  try {
    if (present(maintenance)) throw new WorldRootBusy("managed recovery is holding its maintenance lease");
  } catch (error) { fs.rmdirSync(entry); throw error; }
  const writer = { count: 1, entry };
  writers.set(dir, writer);
  return once(() => { if (--writer.count === 0) releaseWriter(dir, entry); });
}

export function withWorldRootWriter<T>(root: string, work: () => T): T {
  const release = acquireWorldRootWriter(root);
  try { return work(); } finally { release(); }
}

function isDeadLocalWriter(name: string) {
  const match = writerName.exec(name);
  if (!match || match[1] !== localHost) return false;
  const pid = Number(match[2]);
  if (!Number.isSafeInteger(pid) || pid < 1 || pid > 0x7fffffff) return false;
  try { process.kill(pid, 0); return false; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; }
}

/** The caller releases only after it has verified a safe terminal state, including rollback.
 * An interrupted recovery deliberately leaves the marker in place; a restart must not serve
 * potentially mixed files. Local filesystem and cooperating, upgraded processes only. */
export function acquireWorldRootMaintenance(root: string): Release {
  const { dir, maintenance } = layout(root);
  try { fs.mkdirSync(maintenance, { mode: 0o700 }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new WorldRootBusy("another or interrupted managed recovery holds its maintenance lease");
    throw error;
  }
  try {
    for (const name of fs.readdirSync(dir)) {
      if (name === "maintenance") continue;
      if (isDeadLocalWriter(name)) {
        try { fs.rmdirSync(path.join(dir, name)); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      } else if (present(path.join(dir, name))) {
        throw new WorldRootBusy("a sequencer or other writer still holds the root");
      }
    }
    syncDir(dir);
  } catch (error) {
    // No recovery work has begun; withdrawing our marker is safe.
    fs.rmdirSync(maintenance);
    syncDir(dir);
    throw error;
  }
  exclusive.add(dir);
  return once(() => {
    fs.rmdirSync(maintenance);
    exclusive.delete(dir);
    syncDir(dir);
  });
}
