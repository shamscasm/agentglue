// Publish-gate smoke tests: the package must import cleanly and the CLI
// must respond to invocation. Detailed behavior is covered end to end by
// the hub suite and the examples/harness verify scripts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const cli = join(here, "..", "src", "cli.mjs");

test("modules import cleanly", async () => {
  const client = await import("../src/client.mjs");
  const runtimes = await import("../src/runtimes.mjs");
  assert.ok(client, "client module loads");
  assert.ok(runtimes, "runtimes module loads");
});

test("cli with no args prints usage and exits non-zero", () => {
  const result = spawnSync(process.execPath, [cli], { encoding: "utf8" });
  const output = `${result.stdout}${result.stderr}`;
  assert.match(output, /pair|run|status|uninstall/, "usage mentions the commands");
  assert.notEqual(result.status, 0, "no-args invocation does not pretend success");
});

test("cli status without pairing reports honestly", () => {
  const result = spawnSync(process.execPath, [cli, "status"], {
    encoding: "utf8",
    env: { ...process.env, HOME: "/tmp/agentglue-smoke-nohome" },
  });
  const output = `${result.stdout}${result.stderr}`;
  assert.match(output, /not paired|no config|pair/i, "unpaired status says so");
});
