// The preview must stop at its ownership probe, without writing to another world.
import { ENGINE } from "../gate/common.ts";
import { suite } from "../gate/suite.ts";

const S = suite("interaction-preview");
const requests: string[] = [];
const unrelated = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
  requests.push(`${request.method} ${new URL(request.url).pathname}`);
  return Response.json({ sha: "unrelated-server", instance: "not-the-fixture" });
} });
try {
  const timeout = AbortSignal.timeout(10_000);
  const child = Bun.spawn([process.execPath, "tools/interaction-preview.ts"], {
    cwd: ENGINE,
    env: { ...process.env, INTERACTION_PREVIEW_RENDERER_PORT: String(unrelated.port) },
    stdout: "ignore", stderr: "pipe", signal: timeout,
  });
  const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  S.check("IP1 preview exits at the ownership probe", !timeout.aborted && code === 2 && stderr.includes("is already serving something"), { code, stderr });
  S.check("IP2 the unrelated listener sees only the read-only probe", requests.length === 1 && requests[0] === "GET /version", requests);
} finally {
  unrelated.stop(true);
}
S.done();
