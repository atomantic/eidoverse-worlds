// tools/operator/managed-identity.ts — the PortOS-facing, local-only identity repair (tools/world.ts managed-identity).
// A world translated with no bound owner keeps its owners as imported identities (no account). Once the owner's
// TRUST_NAMES account (`local:<name>`) has signed in, it wears a fresh identity of its own and operator-repair bind
// refuses. This adopts the imported owner for that account, releasing the fresh identity, but ONLY when the fresh
// identity holds no record of its own in any world on this server (an entry, a role, a ban or mute: operator-bind's
// ownIn); one with a record is two people's history, an alias merge, and is refused. Poses are not records: the
// released identity's pose is dropped from every world. Review runs under an ordinary writer registration; apply
// runs under the root's maintenance lease (no sequencer), re-checks everything and needs review's exact approval.
import { WORLD_CLI_RE } from "../../shared/world-name.js";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { custodyAt, modLogAt } from "../../server/custody.ts";
import { directoryFor, foldName, isMinted, accountTag, nameTagKey, type Entry } from "../../server/directory.ts";
import { directoryFileIn, custodyFileIn } from "../../server/key-files.ts";
import { replaceDurable } from "../../server/durable.ts";
import { isWorldDir } from "../../server/live-host.ts";
import { readLog, fold } from "../../shared/protocol/fold.js";
import { isOwner } from "../../shared/protocol/roles.js";
import { effectiveIn, isBanned } from "../../shared/protocol/authority.js";
import { ownIn } from "./operator-bind.ts";

export const MANAGED_IDENTITY_VERSION = 1;
const LOCAL = /^local:(\S{1,64})$/;

/** A refusal with a stable code (the receipt's `code`); nothing was changed when one is thrown. */
export class IdentityRefusal extends Error { constructor(readonly code: string, message: string) { super(message); this.name = "IdentityRefusal"; } }
const no = (code: string, message: string): never => { throw new IdentityRefusal(code, message); };

export type IdentityInput = { account: string; imported?: string; approved?: string };

export async function readIdentityInput(stream: ReadableStream<Uint8Array>): Promise<IdentityInput> {
  const reader = stream.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > 16_384) no("input", "Identity repair input is too large");
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  let body: any;
  try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { body = null; }
  if (!body || Array.isArray(body) || typeof body !== "object" || Object.keys(body).some((k) => !["account", "imported", "approved"].includes(k))
    || Object.values(body).some((value) => typeof value !== "string") || typeof body.account !== "string")
    no("input", "Expected {\"account\": \"local:<name>\", \"imported\"?: \"u-…\", \"approved\"?: \"<hex>\"} on stdin");
  return body;
}

const sha256 = (...parts: (Buffer | string)[]) => { const h = crypto.createHash("sha256");
  for (const p of parts) { const b = Buffer.isBuffer(p) ? p : Buffer.from(p); h.update(`${b.length}:`); h.update(b); } return h.digest("hex"); };
const bytesOr = (file: string) => (fs.existsSync(file) ? fs.readFileSync(file) : Buffer.alloc(0));
const worldDirsIn = (root: string) => fs.readdirSync(root).filter((n) => WORLD_CLI_RE.test(n)).sort().map((n) => path.join(root, n)).filter((d) => isWorldDir(d));

/** What adopting `imported` for `account` would do in `world`, or an IdentityRefusal. Read-only. */
export function reviewManagedIdentity(root: string, world: string, input: IdentityInput) {
  if (!WORLD_CLI_RE.test(world)) no("usage", `"${world.slice(0, 64)}" isn't a world name`);
  const wd = path.join(root, world);
  if (!isWorldDir(wd)) no("not-translated", `"${world}" is not a translated world on this server`);
  const local = LOCAL.exec(input.account);
  if (!local) no("account-shape", "The account must be a TRUST_NAMES account, local:<name>");
  const folded = foldName(local![1]);
  if (!folded) no("account-shape", "The account's name folds to nothing");
  if (input.imported !== undefined && !isMinted(input.imported)) no("input", "imported must be a u- identity");
  const dir = directoryFor(root);
  const log = readLog(fs.readFileSync(path.join(wd, "world.jsonl")));
  const state = fold(log), wc = state.entities?.["@world"]?.c ?? {};
  const candidates = [...ownIn(wd)].filter((id) => { const e = dir.entry(id); return e?.kind === "imported" && e.subs.length === 0 && !e.world && foldName(e.name) === folded; }).sort();
  if (!candidates.length) {
    const worn = dir.idOfSub(input.account);
    if (worn && ownIn(wd).has(worn) && isOwner(effectiveIn(state, worn, { anon: false })?.role)) no("already-adopted", `${input.account.slice(0, 6)}… already wears an owner of "${world}" (${worn})`);
    no("no-imported", `No unbound imported identity named like the account holds a record in "${world}"`);
  }
  if (candidates.length > 1) no("ambiguous-imported", `${candidates.length} unbound imported identities in "${world}" share that name (${candidates.join(", ")}); none is adopted`);
  const imported = candidates[0], importedName = dir.nameOf(imported) ?? imported;
  if (input.imported !== undefined && input.imported !== imported) no("imported-mismatch", `The named identity ${input.imported} is not the one imported identity with that name here (${imported})`);
  const mod = { mod: modLogAt(path.join(wd, "world.mod.jsonl")).mod, now: Date.now };
  if (!isOwner(wc[`roles:${imported}`]) || !isOwner(effectiveIn(state, imported, { anon: false })?.role) || isBanned(mod, imported))
    no("not-owner", `${importedName} (${imported}) does not hold owner on @world in "${world}"`);
  const worn = dir.idOfSub(input.account);
  let release: { id: string; entry: Entry } | null = null;
  if (worn) {
    const e = dir.entry(worn);
    if (!e || e.kind !== "account" || e.world || e.subs.length !== 1 || e.subs[0] !== input.account)
      no("shared-identity", `The account's identity ${worn} is not a plain identity of this account alone; it is not released`);
    const holding = worldDirsIn(root).filter((d) => ownIn(d).has(worn)).map((d) => path.basename(d));
    if (holding.length) no("has-records", `The account's identity ${worn} has records of its own in ${holding.map((w) => `"${w}"`).join(", ")}; joining two people's history is an alias merge, which this repair does not do`);
    release = { id: worn, entry: JSON.parse(JSON.stringify(e)) };
  }
  const directoryDigest = sha256(bytesOr(directoryFileIn(root)));
  const worldDigest = sha256(bytesOr(path.join(wd, "world.jsonl")), bytesOr(path.join(wd, "world.mod.jsonl")));
  const approved = crypto.createHmac("sha256", custodyAt(custodyFileIn(root)).secret("managed-identity-v1"))
    .update(JSON.stringify([MANAGED_IDENTITY_VERSION, fs.realpathSync(root), world, imported, input.account, release?.id ?? null, directoryDigest, worldDigest])).digest("hex");
  return { world, imported: { id: imported, name: importedName }, accountTag: accountTag(input.account, nameTagKey(root)), willRelease: release?.id ?? null, release, approved };
}

/** Apply a reviewed adoption. The caller holds the root's maintenance lease and has matched the approval. Steps, each a
 *  state the sequencer may serve: drop the released identity's poses, forget it, bind the account, record the repair. */
export function applyManagedIdentity(root: string, reviewed: ReturnType<typeof reviewManagedIdentity>, account: string, done: string[]) {
  const dir = directoryFor(root), posesDropped: string[] = [];
  if (reviewed.release) {
    const gone = reviewed.release.id;
    for (const d of worldDirsIn(root)) {
      const file = path.join(d, "poses.json");
      if (!fs.existsSync(file)) continue;
      let poses: Record<string, unknown>;
      try { poses = JSON.parse(fs.readFileSync(file, "utf8")); } catch { continue; }
      if (!poses || typeof poses !== "object" || !Object.hasOwn(poses, gone)) continue;
      delete poses[gone];
      replaceDurable(file, JSON.stringify(poses));
      posesDropped.push(path.basename(d));
    }
    done.push("poses");
    if (!dir.forgetIdentity(gone, reviewed.release.entry)) throw new Error(`identity ${gone} changed before it could be released`);
    done.push("released");
  }
  dir.bind(reviewed.imported.id, account);
  done.push("bound");
  const rec = { ts: Date.now(), actor: "system", verb: "adopt", who: reviewed.imported.id, released: reviewed.release?.id ?? null, by: "managed-identity", operator: true };
  let logged: string | null = "world.mod.jsonl", warn: string | undefined;
  try { modLogAt(path.join(root, reviewed.world, "world.mod.jsonl")).appendMod(rec); }
  catch (e) { logged = null; warn = `adopted, but world.mod.jsonl took no record (${(e as Error)?.message ?? e}): add this line by hand: ${JSON.stringify(rec)}`; }
  return { posesDropped, logged, ...(warn ? { warn } : {}) };
}

/** After apply: a fresh read of the directory resolves the account to the imported identity, and it is an owner. */
export function verifyManagedIdentity(root: string, world: string, account: string, imported: string) {
  const fresh = JSON.parse(fs.readFileSync(directoryFileIn(root), "utf8")).ids ?? {};
  const wearers = Object.entries<Entry>(fresh).filter(([, e]) => e.subs?.includes(account)).map(([id]) => id);
  const state = fold(readLog(fs.readFileSync(path.join(root, world, "world.jsonl"))));
  const rights = effectiveIn(state, imported, { anon: false });
  if (wearers.length !== 1 || wearers[0] !== imported || !isOwner(rights?.role)) throw new Error("After apply the account does not resolve to an owning identity");
  return { identity: imported, role: rights.role };
}
