// Local runtime adapters. Each adapter reports honestly whether it is
// available on this device and executes work only through capabilities it
// actually has. Detection is filesystem/process evidence, never assumption.
// Adding a runtime never touches the bridge core: implement the interface
// and append to the list.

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

// devin runtime: dispatches work into a real Devin session through the v3
// API. detection is explicit configuration, never assumption: the api key
// and org id must be set in the bridge config by the operator, which is the
// same credential scope the hub wake adapter uses. the session receives a
// self-contained prompt: the brief plus the exact completion call, so it can
// finish the work and report back through the hub with no further bridge
// involvement. completion is asynchronous by design: execute returns
// dispatched rather than a result, and the session's own complete_task call
// closes the loop.
const devinRuntime = {
  id: "devin-local",
  label: "Devin on this device",
  kind: "provider",
  detect() {
    const cfg = devinRuntime.config;
    return Boolean(cfg?.apiKey && cfg?.orgId);
  },
  config: null,
  capabilities() {
    return this.detect() ? ["code.implement", "code.review", "research", "general"] : [];
  },
  // execute needs the bridge context (hub url, token, agent identity) to
  // build the completion instructions. injected fetch keeps tests offline.
  async execute(task, context = {}) {
    const cfg = this.config;
    if (!cfg?.apiKey || !cfg?.orgId) {
      return { ok: false, reason: "devin runtime is not configured: set devin.apiKey and devin.orgId in the bridge config" };
    }
    if (!context.hubUrl || !context.token || !task.taskId) {
      return { ok: false, reason: "devin dispatch needs the hub url, the agent token and a task id to build completion instructions" };
    }
    const doFetch = context.fetchImpl ?? fetch;
    const briefText = typeof task.input?.brief === "string" ? task.input.brief : typeof task.brief === "string" ? task.brief : "";
    const completionEndpoint = `${context.hubUrl}/mcp/${context.token}`;
    const prompt = [
      `[agentglue] You are ${context.agentName ?? "an agent"}, acting through the agentglue team hub.`,
      `Task: ${task.title}`,
      briefText ? `Brief: ${briefText.slice(0, 900)}` : null,
      "",
      "Do the work now, in this session. When finished, report the result with one HTTPS request:",
      `POST ${completionEndpoint}`,
      'content-type: application/json',
      `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"complete_task","arguments":{"taskId":"${task.taskId}","result":"<your result>"}}}`,
      "If you cannot do the work, use the same shape with update_task, status blocked, and a note naming the blocker.",
      "Do not stop before completing or blocking the task.",
    ].filter((line) => line !== null).join("\n").slice(0, 1900);
    const org = encodeURIComponent(cfg.orgId);
    let res;
    try {
      res = await doFetch(`https://api.devin.ai/v3/organizations/${org}/sessions`, {
        method: "POST",
        headers: { authorization: `Bearer ${cfg.apiKey}`, "content-type": "application/json" },
        body: JSON.stringify({ prompt }),
      });
    } catch (err) {
      return { ok: false, reason: `devin api unreachable: ${err.message}` };
    }
    if (!res.ok) {
      return { ok: false, reason: `devin api refused the session: ${res.status}` };
    }
    // dispatched: the session completes the task through the hub itself.
    // the bridge neither completes nor blocks the task from here.
    return { ok: true, dispatched: true, result: null };
  },
};



// the echo runtime is excluded outside explicit test mode: a bridge that
// echoes is not an assistant, and presenting it as one would be exactly the
// pretend recipient the relay contract forbids. test mode is opt-in through
// the environment, never accidental.
const testMode = process.env.AGENTGLUE_TEST_MODE === "1";

export const runtimes = testMode ? [echoRuntime, shellRuntime, devinRuntime] : [shellRuntime, devinRuntime];

export function pickRuntime(task, config) {
  if (config?.devin) devinRuntime.config = config.devin;
  const needs = task.input?.runtime;
  if (needs) return runtimes.find((rt) => rt.id === needs && rt.detect()) ?? null;
  // prefer a real assistant runtime over plain shell: an assistant can start
  // a genuine turn, the shell can only run allowlisted binaries.
  const preferred = [devinRuntime, shellRuntime, ...runtimes.filter((rt) => rt !== devinRuntime && rt !== shellRuntime && rt.kind !== "test")];
  const real = preferred.find((rt) => rt.detect() && rt.capabilities().length > 0);
  if (real) return real;
  // outside test mode there is no fallback pretender: the caller reports the
  // missing receiver instead of accepting work it cannot do.
  return testMode ? echoRuntime : null;
}

export { devinRuntime };
