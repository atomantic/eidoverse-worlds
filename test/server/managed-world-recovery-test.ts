import assert from "node:assert/strict";
import fs from "node:fs";
import { createHash, createPublicKey, generateKeyPairSync, sign } from "node:crypto";
import path from "node:path";
import { ENGINE, scratch } from "../gate/common.ts";
import { WORLD_ROOT_LEASE } from "../../server/world-root-lease.ts";
import { tryUntil } from "../gate/wait.ts";
import { freePort, scratchState } from "../harness/harness.ts";

const temp = scratch("managed-world-recovery");
const worlds = path.join(temp, "worlds"), sessions = path.join(temp, "sessions.json");
const expiry = Date.now() + 30 * 60_000;
const owner = { sub: "human:legacy:ann", name: "Ann", scopes: ["worlds:join"], exp: expiry };
const session = "a".repeat(64), otherSession = "b".repeat(64), expired = "c".repeat(64), namesake = "d".repeat(64), wrongWorld = "e".repeat(64);
fs.writeFileSync(sessions, JSON.stringify({ [session]: owner, [otherSession]: owner, [expired]: { ...owner, exp: Date.now() - 100 },
  [namesake]: { ...owner, sub: "human:test:not-ann" }, [wrongWorld]: { ...owner, native: true, nativeWorld: "elsewhere" } }));
const env = { ...process.env, WORLDS_DIR: worlds, ...scratchState(path.join(temp, "store")), SESSIONS_PATH: sessions, BACKUPS_DIR: path.join(temp, "backups") };
const run = (args: string[], input?: Record<string, string>, extra: Record<string, string> = {}) => {
  const child = Bun.spawnSync([process.execPath, "tools/world.ts", "managed-recovery", ...args], {
    cwd: ENGINE, env: { ...env, ...extra }, stdin: Buffer.from(JSON.stringify(input ?? { session })), stdout: "pipe", stderr: "pipe", timeout: 45000,
  });
  const out = child.stdout.toString(), parsed = /^managed-recovery-json (.+)$/m.exec(out);
  return { code: child.exitCode, answer: parsed ? JSON.parse(parsed[1]) : null, out, err: child.stderr.toString() };
};
const seed = (name: string, bind: boolean | null = true, ownerAccount = owner.sub) => {
  const d = path.join(worlds, name);
  fs.mkdirSync(d, { recursive: true });
  const nameOnLog = bind === false ? "Unmapped" : ownerAccount === owner.sub ? "Ann" : "Agent Resident";
  const entries = [
    ...(bind === null ? [] : [{ actor: "world", verb: "grant", args: { id: nameOnLog, role: "owner", ...(bind ? { sub: ownerAccount } : {}) } }]),
    { actor: nameOnLog, verb: "say", args: { text: "Hello from old Worlds." } },
  ];
  const text = entries.map((e, seq) => JSON.stringify({ seq, ts: 1790000000000 + seq, ...e })).join("\n") + "\n";
  fs.writeFileSync(path.join(d, "log.jsonl"), text);
  return { d, text };
};
const expectStatus = (r: ReturnType<typeof run>, status: string, code: number) => {
  assert.equal(r.code, code, r.out + r.err);
  assert.equal(r.answer?.status, status, r.out + r.err);
  assert.ok(!r.out.includes(session) && !r.err.includes(session), "credential is never echoed");
  return r.answer;
};

expectStatus(run(["describe"]), "available", 0);
const bound = seed("bound");
// Exercise the live authentication route and the independently started CLI
// against the same deployment session store. No cookie is passed in argv.
const port = freePort(18800), origin = `http://127.0.0.1:${port}`;
const key = generateKeyPairSync("ed25519"), pub = createPublicKey(key.privateKey).export({ format: "der", type: "spki" }) as Buffer;
const iss = "managed-recovery.test", audience = "eidoverse";
const server = Bun.spawn([process.execPath, "server/server.ts"], { cwd: ENGINE, stdout: "ignore", stderr: "inherit",
  env: { ...env, HOST: "127.0.0.1", PORT: String(port), HN_ISSUER_KEY: `ed25519:${pub.subarray(-32).toString("base64url")}`,
    HN_ISS: iss, HN_AUD: audience, HN_NATIVE_ORIGIN: origin, SKIP_OPT_SWEEP: "1" } });
try {
  await tryUntil("the scratch managed Worlds sequencer boots", async () => {
    try { return (await fetch(origin + "/authcfg")).ok; } catch { return false; }
  }, { ms: 8000, step: 100 });
  const now = Math.floor(Date.now() / 1000);
  const claims = Buffer.from(JSON.stringify({ v: 1, iss, aud: audience, sub: owner.sub, name: owner.name, kind: "human",
    scopes: owner.scopes, iat: now, exp: now + 300, jti: "managed-recovery-login" })).toString("base64url");
  const signed = `aid1.${claims}`;
  const response = await fetch(origin + "/auth", { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ token: `${signed}.${sign(null, Buffer.from(signed), key.privateKey).toString("base64url")}` }) });
  assert.equal(response.status, 200);
  const authenticated = /ew_sess=([0-9a-f]{64})/.exec(response.headers.get("set-cookie") ?? "")?.[1];
  assert.ok(authenticated && JSON.parse(fs.readFileSync(sessions, "utf8"))[authenticated]?.sub === owner.sub);
  const result = run(["review", "bound"], { session: authenticated });
  expectStatus(result, "reviewed", 0);
  assert.ok(!result.out.includes(authenticated) && !result.err.includes(authenticated));
  const wrongStore = path.join(temp, "different-sessions.json");
  assert.match(expectStatus(run(["review", "bound"], { session: authenticated }, { SESSIONS_PATH: wrongStore }), "refused", 1).reason, /No current Worlds credential/);
} finally {
  server.kill();
  await server.exited;
}
const unbound = seed("unbound", false);
const ownerless = seed("ownerless", null);
for (const name of ["unbound", "ownerless"]) assert.match(expectStatus(run(["review", name]), "refused", 1).reason, /no verified account binding/);
for (const token of [expired, namesake, wrongWorld]) expectStatus(run(["review", "bound"], { session: token }), "refused", 1);
assert.equal(fs.readFileSync(path.join(unbound.d, "log.jsonl"), "utf8"), unbound.text);
assert.equal(fs.readFileSync(path.join(ownerless.d, "log.jsonl"), "utf8"), ownerless.text);
assert.equal(fs.existsSync(path.join(unbound.d, "world.jsonl")), false);
assert.equal(fs.existsSync(path.join(ownerless.d, "world.jsonl")), false);

const reviewed = expectStatus(run(["review", "bound"]), "reviewed", 0);
assert.match(reviewed.approval, /^[0-9a-f]{64}$/);
assert.match(reviewed.target, /^git:sha(1|256):/);
assert.equal(reviewed.report.claim, undefined);
assert.match(expectStatus(run(["apply", "bound"], { session: otherSession, approved: reviewed.approval }), "refused", 1).reason, /credential changed/);
fs.writeFileSync(path.join(bound.d, "log.jsonl"), bound.text + JSON.stringify({ seq: 2, ts: 1790000000003, actor: "Ann", verb: "say", args: { text: "Later." } }) + "\n");
assert.match(expectStatus(run(["apply", "bound"], { session, approved: reviewed.approval }), "refused", 1).reason, /review it again/);
fs.writeFileSync(path.join(bound.d, "log.jsonl"), bound.text);

const anotherRoot = path.join(temp, "another-worlds");
const twin = path.join(anotherRoot, "bound");
fs.mkdirSync(twin, { recursive: true });
fs.writeFileSync(path.join(twin, "log.jsonl"), bound.text);
assert.match(expectStatus(run(["apply", "bound"], { session, approved: reviewed.approval }, { WORLDS_DIR: anotherRoot }), "refused", 1).reason, /review it again/);
assert.equal(fs.readFileSync(path.join(twin, "log.jsonl"), "utf8"), bound.text);
assert.equal(fs.existsSync(path.join(twin, "world.jsonl")), false);
const applied = expectStatus(run(["apply", "bound"], { session, approved: reviewed.approval }), "applied", 0);
assert.equal(applied.replay.role, "owner");
assert.equal(applied.replay.ownerCount, 1);
assert.match(applied.replay.identity, /^u-/);
assert.equal(fs.readFileSync(path.join(bound.d, "log.original.jsonl"), "utf8"), bound.text);
assert.equal(fs.readFileSync(path.join(applied.backup, "log.jsonl"), "utf8"), bound.text);

const denied = seed("denied");
const deniedLog = denied.text + JSON.stringify({ seq: 2, ts: 1790000000003, actor: "world", verb: "ban", args: { id: "Ann", sub: owner.sub } }) + "\n";
fs.writeFileSync(path.join(denied.d, "log.jsonl"), deniedLog);
const deniedReview = expectStatus(run(["review", "denied"]), "reviewed", 0);
expectStatus(run(["apply", "denied"], { session, approved: deniedReview.approval }), "rolled-back", 1);
assert.equal(fs.readFileSync(path.join(denied.d, "log.jsonl"), "utf8"), deniedLog, "the original survived a failed permission replay");
assert.equal(fs.existsSync(path.join(denied.d, "world.jsonl")), false);
assert.equal(fs.existsSync(path.join(worlds, WORLD_ROOT_LEASE)), false);

const residentId = "f".repeat(32), residentToken = `portos-resident-1.${"9".repeat(64)}`;
const residentAccount = `agent:token:portos-resident/${residentId}`;
seed("agent", true, residentAccount);
seed("other-agent", true, residentAccount);
fs.writeFileSync(path.join(worlds, ".portos-resident.json"), JSON.stringify({ v: 1, world: "agent", id: residentId, name: "Agent Resident",
  sha256: createHash("sha256").update(residentToken).digest("hex") }), { mode: 0o600 });
expectStatus(run(["review", "agent"], { agentToken: residentToken }), "reviewed", 0);
assert.match(expectStatus(run(["review", "other-agent"], { agentToken: residentToken }), "refused", 1).reason, /No current Worlds credential/);
const legacyTokens = path.join(temp, "legacy-tokens.json"), legacy = "this-is-a-real-legacy-format-token";
fs.writeFileSync(legacyTokens, JSON.stringify({ [legacy]: { id: "legacy" } }), { mode: 0o600 });
seed("legacy", true, "agent:token:legacy");
assert.match(expectStatus(run(["review", "legacy"], { agentToken: legacy }, { AGENT_TOKENS_PATH: legacyTokens }), "refused", 1).reason, /No current Worlds credential/);

const faults = seed("faults");
const faultReview = expectStatus(run(["review", "faults"]), "reviewed", 0);
const applyFault = (extra: Record<string, string>) => run(["apply", "faults"], { session, approved: faultReview.approval }, extra);
expectStatus(applyFault({ WORLD_TS_FAULT_AT_STEP: "1" }), "refused", 1);
assert.equal(fs.readFileSync(path.join(faults.d, "log.jsonl"), "utf8"), faults.text);
assert.equal(fs.existsSync(path.join(worlds, WORLD_ROOT_LEASE)), false);
assert.equal(applyFault({ WORLD_TS_DIE_AT_STEP: "1" }).code, 9);
assert.equal(fs.existsSync(path.join(worlds, WORLD_ROOT_LEASE)), true);
assert.equal(fs.readFileSync(path.join(faults.d, "log.jsonl"), "utf8"), faults.text);
assert.match(expectStatus(run(["review", "faults"]), "refused", 1).reason, /maintenance lease/);
console.log("managed world recovery matches exact proof, preserves the owner and fences an interrupted apply");
