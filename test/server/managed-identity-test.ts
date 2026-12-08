// managed-identity-test — tools/world.ts managed-identity (tools/operator/managed-identity.ts) on worlds translated with
// --operator-only-no-owner, whose owners are imported identities with no account. A TRUST_NAMES account that never signed
// in is adopted plainly; one that signed in and holds only a pose is released and adopted; one whose fresh identity wrote an
// entry (in another world), a name two imported identities share, a non-owner and a v1 world are refused, changing nothing.
// A stale approval, a directory or world change after review, and a running sequencer fail closed. After apply and a
// restart, a TRUST_NAMES join as the account is the imported identity, an owner.
//   BUN_RUNTIME_TRANSPILER_CACHE_PATH=0 bun test/server/managed-identity-test.ts
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { ENGINE, scratch } from "../gate/common.ts";
import { tryUntil } from "../gate/wait.ts";
import { freePort, scratchState } from "../harness/harness.ts";
import { WORLD_ROOT_LEASE } from "../../server/world-root-lease.ts";
import { directoryAt } from "../../server/directory.ts";
import { custodyFileIn, directoryFileIn } from "../../server/keyfiles.ts";
import { helloOf } from "../../shared/protocol/hello.js";
import { readLog, fold } from "../../shared/protocol/fold.js";
import { effectiveIn } from "../../shared/protocol/authority.js";

const temp = scratch("managed-identity"), worlds = path.join(temp, "worlds");
const env = { ...process.env, WORLDS_DIR: worlds, ...scratchState(path.join(temp, "store")), BACKUPS_DIR: path.join(temp, "backups"),
  AGENT_TOKENS_PATH: path.join(temp, "tokens.json"), SESSIONS_PATH: path.join(temp, "sessions.json"), TRUST_NAMES: "" };
const T0 = 1790000000000;
const v1 = (name: string, L: [string, string, any][]) => { const d = path.join(worlds, name); fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, "log.jsonl"), L.map(([actor, verb, args], k) => JSON.stringify({ seq: k, ts: T0 + k * 1000, actor, verb, args })).join("\n") + "\n"); };
const tool = (args: string[], stdin?: unknown) => { const r = Bun.spawnSync([process.execPath, "tools/world.ts", ...args], { cwd: ENGINE, env,
  stdin: stdin === undefined ? "ignore" : Buffer.from(typeof stdin === "string" ? stdin : JSON.stringify(stdin)), stdout: "pipe", stderr: "pipe", timeout: 60_000 });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() }; };
const tagged = (out: string, tag: string) => { const l = out.split("\n").find((x) => x.startsWith(`${tag} `)); return l ? JSON.parse(l.slice(tag.length + 1)) : null; };
// translated as an operator with no owner bound (TRUST_NAMES off: no name is an account at translation time)
const translate = (name: string) => { const dry = tool(["translate", "--dry-run", "--no-founder-key", "--json", "--", name]);
  const up = tool(["translate", "--no-founder-key", "--operator-only-no-owner", "--approved", tagged(dry.out, "report-json")?.hash ?? "none", "--json", "--", name]);
  assert.equal(up.code, 0, up.out + up.err); };
const mi = (args: string[], input: unknown) => { const r = tool(["managed-identity", ...args], input);
  return { ...r, answer: tagged(r.out, "managed-identity-json") }; };
const expect = (r: ReturnType<typeof mi>, status: string, code: number, refusal?: string) => {
  assert.equal(r.code, code, r.out + r.err); assert.equal(r.answer?.status, status, r.out + r.err); assert.equal(r.answer?.v, 1);
  if (refusal) assert.equal(r.answer.code, refusal, r.out + r.err);
  return r.answer; };
const directory = () => directoryAt(directoryFileIn(worlds));
const dirBytes = () => fs.readFileSync(directoryFileIn(worlds), "utf8");
const poses = (w: string) => { const f = path.join(worlds, w, "poses.json"); return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, "utf8")) : {}; };
const importedNamed = (name: string) => Object.entries<any>(JSON.parse(dirBytes()).ids).filter(([, e]) => e.kind === "imported" && e.name === name).map(([id]) => id);
// Success receipts name an account tag, never the account, and never a custody private key. The assertion text stays free of both.
const noSecrets = (r: { out: string; err: string }) => {
  const text = `${r.out}\n${r.err}`;
  assert.equal(/local:[^\s"\\]+/.test(text), false, "the verb printed an account");
  const c = JSON.parse(fs.readFileSync(custodyFileIn(worlds), "utf8"));
  const privs = [c.sequencer?.priv, c.operator?.priv, ...Object.values(c.holders ?? {}).map((k: any) => k?.priv)]
    .filter((p): p is string => typeof p === "string" && p.length > 8);
  assert.equal(privs.some((p) => text.includes(p)), false, "the verb printed custody material");
};

v1("plain", [["world", "grant", { id: "Ann", role: "owner" }], ["Ann", "say", { text: "mine" }]]);
v1("fresh", [["world", "grant", { id: "Bea", role: "owner" }], ["Bea", "say", { text: "mine" }]]);
v1("wrote", [["world", "grant", { id: "Cal", role: "owner" }], ["Cal", "say", { text: "mine" }]]);
v1("dupes", [["world", "grant", { id: "Dee", role: "owner" }], ["world", "grant", { id: "DEE", role: "owner" }], ["Dee", "say", { text: "two of us" }]]);
v1("member", [["world", "grant", { id: "Fay", role: "owner", sub: "human:test:fay" }], ["Fay", "grant", { id: "Eve", role: "builder" }], ["Eve", "say", { text: "a builder" }]]);
v1("other", [["world", "grant", { id: "Gus", role: "owner", sub: "human:test:gus" }], ["Gus", "say", { text: "the commons" }]]);
for (const w of ["plain", "fresh", "wrote", "dupes", "member", "other"]) translate(w);
v1("legacy", [["world", "grant", { id: "Hal", role: "owner" }]]);
const [annImported] = importedNamed("Ann"), [beaImported] = importedNamed("Bea");
assert.ok(annImported && beaImported && importedNamed("Cal").length === 1);

// the live shape: a TRUST_NAMES sequencer, whose joins mint the accounts' fresh identities
const boot = async () => {
  const port = freePort(19300), origin = `http://127.0.0.1:${port}`;
  const server = Bun.spawn([process.execPath, "server/server.ts"], { cwd: ENGINE, stdout: "ignore", stderr: "inherit",
    env: { ...env, TRUST_NAMES: "1", HOST: "127.0.0.1", PORT: String(port), SKIP_OPT_SWEEP: "1" } });
  await tryUntil("the scratch TRUST_NAMES sequencer boots", async () => { try { return (await fetch(origin + "/authcfg")).ok; } catch { return false; } }, { ms: 15000, step: 100 });
  const join = (world: string, id: string) => new Promise<{ ws: WebSocket; snapshot: any; msgs: any[] }>((res, rej) => {
    const ws = new WebSocket(origin.replace("http", "ws") + "/ws"), msgs: any[] = [];
    const t = setTimeout(() => rej(new Error(`${id} in ${world}: no snapshot (${JSON.stringify(msgs).slice(0, 400)})`)), 10_000);
    ws.onmessage = (e) => { const m = JSON.parse(String(e.data)); msgs.push(m); if (m.type === "snapshot") { clearTimeout(t); res({ ws, snapshot: m, msgs }); } };
    ws.onopen = () => ws.send(JSON.stringify({ type: "join", hello: helloOf(), world, id, replica: true }));
  });
  const leave = async (c: { ws: WebSocket }) => { const closed = new Promise((r) => c.ws.addEventListener("close", r)); c.ws.close(); await closed; };
  const stop = async () => { server.kill(); await server.exited; };
  return { join, leave, stop };
};

const s1 = await boot();
try {
  for (const w of ["fresh", "other"]) { const bea = await s1.join(w, "Bea"); bea.ws.send(JSON.stringify({ type: "pose", pose: { p: [1, 0, 1], r: 0 } })); await s1.leave(bea); }
  const cal = await s1.join("other", "Cal");
  const said = new Promise<any>((res) => cal.ws.addEventListener("message", (e) => { const m = JSON.parse(String(e.data)); if (m.id === "say1") res(m); }));
  cal.ws.send(JSON.stringify({ type: "request", id: "say1", verb: "say", args: { text: "hello, I am new here" } }));
  assert.notEqual((await said).ok, false, "a newcomer may speak");
  await s1.leave(cal);
  // apply cannot run while the sequencer holds the root (checked before anything is read)
  assert.match(expect(mi(["apply", "fresh"], { account: "local:bea", approved: "0".repeat(64) }), "refused", 1, "root-busy").reason, /sequencer or other writer/);
  await tryUntil("Bea's poses are remembered", () => !!poses("fresh") && Object.keys(poses("fresh")).length > 0 && Object.keys(poses("other")).length > 0, { ms: 5000, step: 100 });
  // PortOS reviews while the sequencer is up (it stops the writer only for apply) and passes the reviewed id back.
  const live = mi(["review", "fresh"], { account: "local:bea" });
  const liveAnswer = expect(live, "reviewed", 0);
  assert.equal(liveAnswer.imported.id, beaImported);
  assert.equal(liveAnswer.willRelease, directory().idOfSub("local:bea"));
  assert.deepEqual(Object.keys(liveAnswer).sort(), ["accountTag", "approval", "imported", "status", "v", "willRelease", "world"]);
  noSecrets(live);
  const livePlain = mi(["review", "plain"], { account: "local:ann" });
  assert.equal(expect(livePlain, "reviewed", 0).willRelease, null);
  assert.equal(livePlain.answer.imported.id, annImported);
  noSecrets(livePlain);
} finally { await s1.stop(); }
const beaFresh = directory().idOfSub("local:bea")!, calFresh = directory().idOfSub("local:cal")!;
assert.ok(beaFresh && beaFresh !== beaImported && calFresh, "joining minted fresh identities for the accounts");
assert.ok(poses("fresh")[beaFresh] && poses("other")[beaFresh], "the fresh identity has a pose in both worlds it visited");

const describedRun = mi(["describe"], undefined);
const described = expect(describedRun, "available", 0);
noSecrets(describedRun);
assert.deepEqual(described.verbs, ["review", "apply"]);
expect(mi(["review"], { account: "local:ann" }), "refused", 1, "usage");
expect(mi(["review", "plain"], "not json"), "refused", 1, "input");
expect(mi(["review", "plain"], { account: "local:ann", extra: "x" }), "refused", 1, "input");
expect(mi(["apply", "plain"], { account: "local:ann" }), "refused", 1, "approval-required");

// refusals: each leaves the directory and every world as they were
{ const before = dirBytes(), logs = ["wrote", "dupes", "member", "other"].map((w) => fs.readFileSync(path.join(worlds, w, "world.jsonl"), "utf8"));
  assert.match(expect(mi(["review", "wrote"], { account: "local:cal" }), "refused", 1, "has-records").reason, /"other"/);
  expect(mi(["review", "dupes"], { account: "local:dee" }), "refused", 1, "ambiguous-imported");
  expect(mi(["review", "member"], { account: "local:eve" }), "refused", 1, "not-owner");
  expect(mi(["review", "legacy"], { account: "local:hal" }), "refused", 1, "not-translated");
  expect(mi(["review", "plain"], { account: "human:test:ann" }), "refused", 1, "account-shape");
  expect(mi(["review", "plain"], { account: "local:nobody" }), "refused", 1, "no-imported");
  expect(mi(["review", "fresh"], { account: "local:bea", imported: annImported }), "refused", 1, "imported-mismatch");
  expect(mi(["apply", "wrote"], { account: "local:cal", approved: "f".repeat(64) }), "refused", 1, "has-records");
  assert.equal(dirBytes(), before);
  assert.deepEqual(["wrote", "dupes", "member", "other"].map((w) => fs.readFileSync(path.join(worlds, w, "world.jsonl"), "utf8")), logs);
  assert.equal(directory().idOfSub("local:cal"), calFresh); }

// a plain adopt: the account never signed in, so nothing is released
{ const r = expect(mi(["review", "plain"], { account: "local:ann" }), "reviewed", 0);
  assert.deepEqual(r.imported, { id: annImported, name: "Ann" }); assert.equal(r.willRelease, null); assert.match(r.accountTag, /^[0-9a-f]{4}$/);
  assert.match(r.approval, /^[0-9a-f]{64}$/);
  const appliedPlain = mi(["apply", "plain"], { account: "local:ann", imported: annImported, approved: r.approval });
  const a = expect(appliedPlain, "applied", 0);
  noSecrets(appliedPlain);
  assert.equal(a.released, null); assert.deepEqual(a.posesDropped, []); assert.equal(a.logged, "world.mod.jsonl");
  assert.deepEqual(a.replay, { identity: annImported, role: "owner" });
  assert.equal(directory().idOfSub("local:ann"), annImported);
  expect(mi(["review", "plain"], { account: "local:ann" }), "refused", 1, "already-adopted"); }

// adopt and release, through every way an approval goes stale first
{ const r = expect(mi(["review", "fresh"], { account: "local:bea" }), "reviewed", 0);
  assert.deepEqual(r.imported, { id: beaImported, name: "Bea" }); assert.equal(r.willRelease, beaFresh);
  const tampered = (r.approval[0] === "0" ? "1" : "0") + r.approval.slice(1);
  expect(mi(["apply", "fresh"], { account: "local:bea", approved: tampered }), "refused", 1, "stale-approval");
  directory().resolve({ sub: "local:zed", name: "Zed" });   // the directory changes after review
  expect(mi(["apply", "fresh"], { account: "local:bea", approved: r.approval }), "refused", 1, "stale-approval");
  const r2 = expect(mi(["review", "fresh"], { account: "local:bea" }), "reviewed", 0);
  assert.notEqual(r2.approval, r.approval);
  fs.appendFileSync(path.join(worlds, "fresh", "world.mod.jsonl"), JSON.stringify({ ts: Date.now(), actor: "system", verb: "unmute", who: calFresh }) + "\n");   // the world changes
  expect(mi(["apply", "fresh"], { account: "local:bea", approved: r2.approval }), "refused", 1, "stale-approval");
  assert.equal(directory().idOfSub("local:bea"), beaFresh, "nothing was released by a refused apply");
  const r3 = expect(mi(["review", "fresh"], { account: "local:bea" }), "reviewed", 0);
  const appliedFresh = mi(["apply", "fresh"], { account: "local:bea", imported: beaImported, approved: r3.approval });
  const a = expect(appliedFresh, "applied", 0);
  noSecrets(appliedFresh);
  assert.equal(a.released, beaFresh); assert.deepEqual(a.posesDropped, ["fresh", "other"]);
  assert.deepEqual(a.replay, { identity: beaImported, role: "owner" });
  const d = directory();
  assert.equal(d.entry(beaFresh), null, "the released identity is forgotten");
  assert.equal(d.idOfSub("local:bea"), beaImported); assert.equal(d.entry(beaImported)?.kind, "account");
  assert.ok(!(beaFresh in poses("fresh")) && !(beaFresh in poses("other")), "its pose is dropped in every world");
  const mod = fs.readFileSync(path.join(worlds, "fresh", "world.mod.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l)).at(-1);
  assert.deepEqual({ verb: mod.verb, who: mod.who, released: mod.released, operator: mod.operator }, { verb: "adopt", who: beaImported, released: beaFresh, operator: true });
  expect(mi(["apply", "fresh"], { account: "local:bea", approved: r3.approval }), "refused", 1, "already-adopted"); }
assert.equal(fs.existsSync(path.join(worlds, WORLD_ROOT_LEASE)), false, "no maintenance lease is left behind");

// after a restart, a TRUST_NAMES join as the account is the imported identity, an owner
const s2 = await boot();
try {
  for (const [w, name, id] of [["fresh", "Bea", beaImported], ["plain", "Ann", annImported]] as const) {
    const c = await s2.join(w, name);
    assert.equal(c.snapshot.yourRights?.role, "owner", `${name} joins "${w}" as its owner: ${JSON.stringify(c.snapshot.yourRights)}`);
    await s2.leave(c);
    assert.equal(directory().idOfSub(`local:${name.toLowerCase()}`), id, `${name}'s account still wears the imported identity after joining`);
    const st = fold(readLog(fs.readFileSync(path.join(worlds, w, "world.jsonl"))));
    assert.equal(effectiveIn(st, id, { anon: false })?.role, "owner");
  }
} finally { await s2.stop(); }
console.log("managed identity adopts an unbound imported owner, releases only a recordless identity and fails closed");
