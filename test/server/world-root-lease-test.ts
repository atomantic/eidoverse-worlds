import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { ENGINE, scratch } from "../gate/common.ts";
import { acquireWorldRootMaintenance, acquireWorldRootWriter, WORLD_ROOT_LEASE, WorldRootBusy } from "../../server/world-root-lease.ts";

const temp = scratch("world-root-lease");
const worlds = path.join(temp, "worlds");
const modulePath = path.join(ENGINE, "server/world-root-lease.ts");
const env = { ...process.env, WORLDS_DIR: worlds, OPT_DIR: path.join(temp, "store"), PORT: "0" };
const run = (args: string[]) => Bun.spawnSync([process.execPath, ...args], { cwd: ENGINE, env, stderr: "pipe", stdout: "pipe", timeout: 15000 });
const held = /Worlds root unavailable.*maintenance lease/;

const releaseWriter = acquireWorldRootWriter(worlds);
const releaseNested = acquireWorldRootWriter(path.join(worlds, "."));
assert.throws(() => acquireWorldRootMaintenance(worlds), WorldRootBusy);
releaseWriter();
assert.throws(() => acquireWorldRootMaintenance(worlds), WorldRootBusy, "a nested caller still owns the writer registration");
releaseNested();

const resume = acquireWorldRootMaintenance(worlds);
assert.throws(() => acquireWorldRootMaintenance(worlds), WorldRootBusy);
const blocked = [
  ["-e", `const { custodyAt } = await import(${JSON.stringify(path.join(ENGINE, "server/custody.ts"))}); custodyAt(${JSON.stringify(path.join(worlds, ".custody.json"))}).sequencer();`],
  ["server/server.ts"],
  ["tools/world.ts", "translate", "sample", "--dry-run", "--no-founder-key"],
  ["tools/world.ts", "rollback", "sample"],
  ["tools/world.ts", "found", "sample", "--owner", "self"],
  ["tools/migrate-identities.ts", "--apply", path.join(worlds, "sample")],
  ["-e", `const { directoryFor } = await import(${JSON.stringify(path.join(ENGINE, "server/directory.ts"))}); directoryFor(process.env.WORLDS_DIR).resolve({ sub: "local:test", name: "test" });`],
];
for (const args of blocked) {
  const child = run(args);
  assert.notEqual(child.exitCode, 0, args.join(" "));
  assert.match(child.stderr.toString(), held, args.join(" "));
}
assert.equal(fs.existsSync(path.join(worlds, ".directory.json")), false);
assert.equal(fs.existsSync(path.join(worlds, ".custody.json")), false);
resume();
const childWriter = run(["-e", `const { acquireWorldRootWriter } = await import(${JSON.stringify(modulePath)}); acquireWorldRootWriter(process.env.WORLDS_DIR); process.exit(0);`]);
assert.equal(childWriter.exitCode, 0, childWriter.stderr.toString());
assert.deepEqual(fs.readdirSync(path.join(worlds, WORLD_ROOT_LEASE)), [], "normal writer exit clears its registration");

const writersFromAnotherProcess = Bun.spawn([process.execPath, "-e", `const { acquireWorldRootWriter } = await import(${JSON.stringify(modulePath)}); acquireWorldRootWriter(process.env.WORLDS_DIR); console.log("ready"); setInterval(() => {}, 10000);`],
  { cwd: ENGINE, env, stdout: "pipe", stderr: "inherit" });
try {
  const read = writersFromAnotherProcess.stdout.getReader();
  const ready = await read.read(); read.releaseLock();
  assert.match(new TextDecoder().decode(ready.value), /ready/);
  assert.throws(() => acquireWorldRootMaintenance(worlds), /other writer/);
} finally {
  writersFromAnotherProcess.kill("SIGKILL");
  await writersFromAnotherProcess.exited;
}
const afterWriterCrash = acquireWorldRootMaintenance(worlds);
afterWriterCrash();

const interrupted = run(["-e", `const { acquireWorldRootMaintenance } = await import(${JSON.stringify(modulePath)}); acquireWorldRootMaintenance(process.env.WORLDS_DIR); process.exit(1);`]);
assert.equal(interrupted.exitCode, 1);
assert.throws(() => acquireWorldRootWriter(worlds), held, "a failed recovery must not let writers reopen the root");
assert.throws(() => acquireWorldRootMaintenance(worlds), /interrupted managed recovery/);
console.log("worlds root lease excludes cross-process writers and retains interrupted recovery");
