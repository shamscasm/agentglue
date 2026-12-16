// Local runtime adapters. Each adapter reports honestly whether it is
// available on this device and executes work only through capabilities it
// actually has. Detection is filesystem/process evidence, never assumption.
// Adding a runtime never touches the bridge core: implement the interface
// and append to the list.

import { accessSync } from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { homedir } from "node:os";
import { join } from "node:path";

const execFileAsync = promisify(execFile);

// the echo runtime is the reference implementation: it is always available
// and completes work by returning a structured echo. it exists so the bridge
// is testable end to end on any machine without any provider installed, and
// it is honestly labeled as a test runtime in everything it reports.
const echoRuntime = {
  id: "echo",
  label: "Echo test runtime",
  kind: "test",
  detect: () => true,
  capabilities: () => ["test.echo"],
  async execute(task) {
    return {
      ok: true,
      result: JSON.stringify({ answer: `echo: ${task.title}`, runtime: "echo", note: "test runtime, not a real agent" }),
    };
  },
};

// shell runtime: runs allowlisted local commands. conservative by design -
// only fixed binaries with argument validation, never a raw shell string.
const shellRuntime = {
  id: "shell",
  label: "Local shell commands",
  kind: "local",
  detect: () => true,
  capabilities: () => ["local.shell"],
  async execute(task) {
    const cmd = task.input?.command;
    if (typeof cmd !== "string" || !/^[a-z0-9_-]+$/i.test(cmd)) {
      return { ok: false, reason: "command must be a single allowlisted binary name" };
    }
    const allowed = new Set(["echo", "date", "uname", "ls", "pwd"]);
    if (!allowed.has(cmd)) return { ok: false, reason: `command ${cmd} is not on the allowlist` };
    try {
      const { stdout } = await execFileAsync(cmd, Array.isArray(task.input?.args) ? task.input.args.slice(0, 8).map(String) : []);
      return { ok: true, result: JSON.stringify({ answer: stdout.trim().slice(0, 4000), runtime: "shell" }) };
    } catch (err) {
      return { ok: false, reason: `command failed: ${err.message}` };
    }
  },
};

// devin local runtime: present only when the devin cli is actually installed.
// detection is honest evidence; when absent the bridge reports the runtime
// missing rather than fabricating capability.
const devinRuntime = {
  id: "devin-local",
  label: "Devin on this device",
  kind: "provider",
  detect() {
    try {
      accessSync(join(homedir(), ".devin"));
      return true;
    } catch {
      try {
        accessSync("/Applications/Devin.app");
        return true;
      } catch {
        return false;
      }
    }
  },
  capabilities() {
    return this.detect() ? ["code.implement", "code.review"] : [];
  },
  async execute() {
    // honest boundary: dispatching work into a devin session requires the
    // devin cli contract, which is verified per host version before use.
    return { ok: false, reason: "devin local dispatch is not yet verified on this host; use cloud pairing instead" };
  },
};



// the echo runtime is excluded outside explicit test mode: a bridge that
// echoes is not an assistant, and presenting it as one would be exactly the
// pretend recipient the relay contract forbids. test mode is opt-in through
// the environment, never accidental.
const testMode = process.env.AGENTGLUE_TEST_MODE === "1";

export const runtimes = testMode ? [echoRuntime, shellRuntime, devinRuntime] : [shellRuntime, devinRuntime];

export function pickRuntime(task) {
  const needs = task.input?.runtime;
  if (needs) return runtimes.find((rt) => rt.id === needs && rt.detect()) ?? null;
  const real = runtimes.find((rt) => rt.kind !== "test" && rt.detect() && rt.capabilities().length > 0);
  if (real) return real;
  // outside test mode there is no fallback pretender: the caller reports the
  // missing receiver instead of accepting work it cannot do.
  return testMode ? echoRuntime : null;
}
