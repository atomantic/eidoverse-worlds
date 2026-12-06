// A real scratch authority: scoped presence cannot cross into a second public world or publish without an explicit grant.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { realpath, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { helloOf } from "../../shared/protocol/hello.js";
import { requester, scratchSequencer } from "../harness/harness.ts";

const token = `portos-resident-1.${randomBytes(32).toString("hex")}`;
const id = randomBytes(16).toString("hex");
const operatorKey = randomBytes(32).toString("hex");
const ownerToken = randomBytes(32).toString("hex");
const runtimeEnv = { HOST: "127.0.0.1", TRUST_NAMES: "0", SKIP_OPT_SWEEP: "1", JOIN_TOKEN: operatorKey, SERVER_OPERATORS: "", UPLOAD_MIN_FREE_MB: "0", AGENT_TOKENS_PATH: "" };
const run = await scratchSequencer("portos-resident", {
  worlds: ["home-yard", "second-yard"],
  owner: "agent:token:fixture-owner",
  serverEnv: runtimeEnv,
  prepare: async (scratch) => {
    runtimeEnv.AGENT_TOKENS_PATH = join(scratch, "tokens.json");
    await writeFile(runtimeEnv.AGENT_TOKENS_PATH, JSON.stringify({ [ownerToken]: { id: "fixture-owner" } }), { mode: 0o600 });
  },
});
const file = join(run.SCRATCH, "worlds", ".portos-resident.json");
async function connect(world: string, agentToken: string, extra: Record<string, unknown> = {}) {
  const ws = new WebSocket(run.BASE.replace("http:", "ws:") + "/ws");
  const reply = await new Promise<any>((done, fail) => {
    const timer = setTimeout(() => { ws.close(); fail(new Error("scratch join timed out")); }, 5_000);
    const finish = (m: unknown) => { clearTimeout(timer); done(m); };
    ws.onopen = () => ws.send(JSON.stringify({ type: "join", world, id: "resident", token: operatorKey, agentToken, replica: true, hello: helloOf(), ...extra }));
    ws.onmessage = (e) => { const m = JSON.parse(String(e.data)); if (["snapshot", "error"].includes(m.type)) finish(m); };
    ws.onclose = () => finish({ type: "closed" });
  });
  return { ws, reply };
}

const upload = (world: string) => fetch(`${run.BASE}/upload?world=${world}`, {
  method: "POST",
  headers: { authorization: `Bearer ${token}`, "content-type": "model/gltf-binary" },
  body: Bun.file(join(import.meta.dir, "../fixtures/props/ball.glb")),
});
const sockets: WebSocket[] = [];
const observe = async (...args: Parameters<typeof connect>) => {
  const joined = await connect(...args); sockets.push(joined.ws); return joined;
};

try {
  const version = await (await fetch(run.BASE + "/version")).json();
  assert.equal(version.capabilities.portosResident, 1);
  const actualRoot = createHash("sha256").update(await realpath(join(run.SCRATCH, "worlds"))).digest("hex");
  const checkRoot = async (value: string, browser = {}) => (await fetch(run.BASE + "/health", {
    headers: { "x-portos-resident-root": value, ...browser },
  })).json();
  assert.equal((await checkRoot(actualRoot)).portosResidentRootMatches, true);
  assert.equal((await checkRoot("0".repeat(64))).portosResidentRootMatches, false);
  assert.equal((await checkRoot(actualRoot, { "sec-fetch-site": "same-origin" })).portosResidentRootMatches, undefined);
  assert.equal((await observe("home-yard", token)).reply.type, "error");
  await writeFile(file + ".next", JSON.stringify({ v: 1, world: "home-yard", id, name: "Fixture resident", sha256: createHash("sha256").update(token).digest("hex") }), { mode: 0o600 });
  await rename(file + ".next", file);
  const identity = (world: string) => fetch(`${run.BASE}/portos-resident/identity?world=${world}`, { method: "POST", headers: { authorization: `Bearer ${token}` } });
  assert.equal((await identity("second-yard")).status, 401);
  const enrolled = await (await identity("home-yard")).json();
  assert.match(enrolled.actor, /^u-[a-z2-7]{20}$/);
  assert.equal(enrolled.name, "Fixture resident");
  const home = (await observe("home-yard", token)).reply;
  assert.equal(home.type, "snapshot");
  assert.equal(home.actor, enrolled.actor);
  assert.notEqual(home.yourRights?.role, "owner");
  assert.equal((await observe("second-yard", token)).reply.type, "error");
  assert.equal((await observe("home-yard", token, { token: "" })).reply.type, "error", "shared door key still applies");
  assert.equal((await observe("home-yard", token, { renderer: true })).reply.type, "error", "cannot act as renderer");
  assert.equal((await observe("home-yard", token, { guest: true })).reply.type, "error", "does not become a guest");
  assert.equal((await upload("home-yard")).status, 401, "enrollment alone grants no publication");
  assert.equal((await upload("second-yard")).status, 401, "another world cannot authorize publication");
  const excluded = await fetch(run.BASE + "/seat-profile", { method: "POST", headers: { authorization: `Bearer ${token}` }, body: "{}" });
  assert.equal(excluded.status, 401, "resident token is not a legacy author credential");
  const owner = await observe("home-yard", ownerToken);
  assert.equal(owner.reply.yourRights?.role, "owner");
  assert.equal((await requester(owner.ws).request("set", { id: "@world", component: `roles:${home.actor}`, value: { role: "owner" } }))?.ok, true);
  const uploaded = await upload("home-yard");
  assert.equal(uploaded.status, 200);
  assert.match((await uploaded.json()).path, /^store\//);
  assert.equal((await upload("second-yard")).status, 401, "even an Owner grant does not expand token scope");
  await unlink(file);
  assert.equal((await observe("home-yard", token)).reply.type, "error", "removing the enrollment revokes new joins");
  assert.equal((await upload("home-yard")).status, 401, "removing it revokes uploads");
  console.log("  PASS resident scoped join, external door, capability, Owner-gated upload, and revocation");
} finally {
  for (const ws of sockets) ws.close();
  await run.cleanup();
}
