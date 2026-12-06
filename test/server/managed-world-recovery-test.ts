import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { ENGINE, scratch } from "../gate/common.ts";
import { WORLD_ROOT_LEASE } from "../../server/world-root-lease.ts";
import { scratchState } from "../harness/harness.ts";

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
const seed = (name: string, bind: boolean | null = true) => {
  const d = path.join(worlds, name);
  fs.mkdirSync(d, { recursive: true });
  const nameOnLog = bind === false ? "Unmapped" : "Ann";
  const entries = [
    ...(bind === null ? [] : [{ actor: "world", verb: "grant", args: { id: nameOnLog, role: "owner", ...(bind ? { sub: owner.sub } : {}) } }]),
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
