// PortOS-facing, local-only v1 recovery contract. No eventual authorization is
// inferred from an operator role, a display name, or an environment account.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { sessionFromCookie } from "../../server/auth.ts";
import { portosResidentAccount } from "../../server/portos-resident.ts";
import { custodyAt } from "../../server/custody.ts";
import { custodyVerdict } from "../../server/custody-check.ts";
import { directoryFor } from "../../server/directory.ts";
import { custodyFileIn } from "../../server/key-files.ts";
import { openLive } from "../../server/live-host.ts";
import { ENGINE_CATALOGUE } from "../../server/model-catalogue.ts";
import { sourceRevisionOf, sourceTreeSha256 } from "../../server/provenance.ts";
import { digest } from "../../shared/protocol/fold.js";
import { isOwner } from "../../shared/protocol/roles.js";
import { effectiveIn, isBanned } from "../../shared/protocol/authority.js";
import { oldOwners, reportV1World, warmHulls } from "./world.ts";

export const MANAGED_RECOVERY_VERSION = 1;

export type RecoveryInput = { session?: string; agentToken?: string; approved?: string };

export async function readRecoveryInput(stream: ReadableStream<Uint8Array>): Promise<RecoveryInput> {
  const reader = stream.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > 16_384) throw new Error("Recovery input is too large");
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!body || Array.isArray(body) || typeof body !== "object" || Object.keys(body).some((k) => !["session", "agentToken", "approved"].includes(k))
      || Object.values(body).some((value) => typeof value !== "string")
      || Object.hasOwn(body, "session") === Object.hasOwn(body, "agentToken")) throw new Error();
    return body;
  } catch { throw new Error("Expected one Worlds credential and an optional approval hash on stdin"); }
}

function proveAccount(input: RecoveryInput, world: string) {
  if (input.session !== undefined && /^[0-9a-f]{64}$/.test(input.session)) {
    const session = sessionFromCookie(`ew_sess=${input.session}`);
    if (session && Array.isArray(session.scopes) && session.scopes.includes("worlds:join") && (!session.nativeWorld || session.nativeWorld === world) && (!session.native || session.nativeWorld === world))
      return { account: session.sub, proof: `session:${input.session}` };
  }
  if (input.agentToken !== undefined) {
    // Legacy agent tokens carry no world scope and are not recovery credentials.
    const agent = portosResidentAccount(input.agentToken, world);
    if (agent) return { account: agent.account, proof: `agent:${input.agentToken}` };
  }
  throw new Error("No current Worlds credential proves an account for this world");
}

/** Run under an ordinary writer registration for review, or under the root's
 * exclusive maintenance lease before any apply. The exact credential need
 * only live in this process; neither the report nor its receipt exposes it. */
export async function reviewManagedRecovery(root: string, repo: string, world: string, input: RecoveryInput) {
  const worldDir = path.join(root, world);
  if (!fs.lstatSync(worldDir, { throwIfNoEntry: false })?.isDirectory()
    || !fs.lstatSync(path.join(worldDir, "log.jsonl"), { throwIfNoEntry: false })?.isFile()) throw new Error("World does not have a plain legacy log");
  const account = proveAccount(input, world);
  const owners = oldOwners(worldDir);
  if (!owners.length || owners.some((owner) => !owner.account)) throw new Error("An existing owner has no verified account binding; no ownership will be assigned");
  const ownerAccounts = [...new Set(owners.map((owner) => owner.account!))].sort();
  if (!ownerAccounts.includes(account.account)) throw new Error("This credential does not prove an existing bound owner");
  await warmHulls(worldDir);
  const { report, hash } = reportV1World(worldDir, { name: world });
  if (report.refused || report.source.unparsedLines || report.entries.divergences) throw new Error("This world did not produce a clean translation report");
  if (report.ownerWarning || report.claim) throw new Error("The translation would not preserve reviewed ownership");
  const target = sourceRevisionOf(repo).sourceRevision;
  const tree = sourceTreeSha256(repo);
  const custody = custodyAt(custodyFileIn(root));
  const approved = crypto.createHmac("sha256", custody.secret("managed-recovery-v1"))
    .update(JSON.stringify([MANAGED_RECOVERY_VERSION, fs.realpathSync(root), world, account.account, account.proof, ownerAccounts, target, tree, hash])).digest("hex");
  return { approved, translatorHash: hash, report, account: account.account, ownerAccounts, target, tree };
}

export function verifyManagedRecovery(root: string, world: string, account: string, ownerAccounts: string[], expectedDigest: string) {
  const dir = directoryFor(root);
  const actors = ownerAccounts.map((owner) => dir.idOfSub(owner));
  const actor = dir.idOfSub(account);
  if (!actor || actors.some((id) => id === null) || new Set(actors).size !== actors.length)
    throw new Error("The replay does not resolve every existing owner to a distinct identity");
  // An isolated, eager authority replay in this process, not a live socket or
  // shared server/world cache; openLive verifies the chain and custody too.
  const live = openLive(path.join(root, world), world, { readOnly: true, eager: true, catalogue: ENGINE_CATALOGUE });
  const state = live.state(), components = state.entities?.["@world"]?.c ?? {};
  const actual = Object.keys(components).filter((key) => key.startsWith("roles:") && isOwner(components[key])).map((key) => key.slice(6)).sort();
  if (state.status !== "ok" || digest(state) !== expectedDigest || !custodyVerdict(custodyFileIn(root), live.entries).ok || JSON.stringify(actual) !== JSON.stringify([...actors].sort()))
    throw new Error("The replay does not preserve the exact set of existing world owners");
  const rights = effectiveIn(state, actor, { anon: false });
  if (!rights || !isOwner(rights.role) || isBanned(live, actor)) throw new Error("The authenticated account is not an owner after replay");
  return { identity: actor, role: rights.role, permissions: rights.permissions, ownerCount: actual.length, entries: live.entries.length };
}
