import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";

const here = dirname(fileURLToPath(import.meta.url));
const scratch = mkdtempSync(join(tmpdir(), "agentglue-test-"));
process.env.AGENTGLUE_HOME = join(scratch, "home");
process.env.FAKE_LOG = join(scratch, "claude.log");
process.env.PATH = `${join(here, "bin")}${delimiter}${process.env.PATH}`;

const { loadTeams, parseInvite, saveAgents, forgetAgent } = await import("../src/config.mjs");
const { runtime } = await import("../src/runtimes.mjs");
const { runAgent } = await import("../src/agent.mjs");
const cli = (...args) => spawnSync(process.execPath, [join(here, "../src/cli.mjs"), ...args], { encoding: "utf8" });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// A hub that accepts one agent and records what it says.
async function fakeHub() {
  const server = new WebSocketServer({ port: 0, handleProtocols: () => "agentglue.crew.v1" });
  await new Promise((r) => server.on("listening", r));
  const got = [];
  const hub = {
    url: `http://localhost:${server.address().port}`, got, ws: null, server,
    send: (frame) => hub.ws.send(JSON.stringify(frame)),
    async until(match) {
      for (let i = 0; i < 400; i += 1) {
        const found = got.find(match);
        if (found) return found;
        await sleep(10);
      }
      throw new Error(`never came. Got: ${JSON.stringify(got)}`);
    },
  };
  server.on("connection", (ws, request) => {
    hub.ws = ws;
    hub.protocols = request.headers["sec-websocket-protocol"];
    ws.on("message", (data) => {
      const frame = JSON.parse(data);
      got.push(frame);
      if (frame.type === "hello") ws.send(JSON.stringify({ type: "welcome", briefing: "BRIEFING", textActions: "ACTIONS" }));
    });
  });
  return hub;
}

const turn = (id, prompt) => ({ type: "turn", turnId: id, reason: "message", taskId: null, prompt, messages: [] });
const session = (id, over = {}) => runtime(id).open({ dir: scratch, access: "edit", hub: "http://hub", token: "agt_x", briefing: "BRIEFING", textActions: "ACTIONS", ...over });
const quiet = { status() {}, delta() {} };

test("invite links are read, and broken ones explained", () => {
  assert.deepEqual(parseInvite("https://hub.example/join#ws_1.abc"), { hub: "https://hub.example", code: "ws_1.abc", workspaceId: "ws_1" });
  assert.throws(() => parseInvite("hello"), /invite link/);
  assert.throws(() => parseInvite("https://hub.example/join"), /no invite in it/);
});

test("tokens are saved for the owner's eyes only", () => {
  saveAgents("http://hub", { id: "ws_1", name: "T" }, [{ id: "a", name: "ann", token: "agt_1" }]);
  saveAgents("http://hub", { id: "ws_1", name: "T2" }, [{ id: "b", name: "bob", token: "agt_2" }]);
  assert.deepEqual(loadTeams()[0].agents.map((a) => a.id), ["a", "b"]);
  assert.equal(statSync(join(process.env.AGENTGLUE_HOME, "crews.json")).mode & 0o777, 0o600);
  forgetAgent("a");
  forgetAgent("b");
  assert.deepEqual(loadTeams(), []);
});

test("the command line explains itself", () => {
  assert.match(cli("--help").stdout, /agentglue join/);
  assert.notEqual(cli().status, 0);
  assert.match(cli("join").stderr, /paste the invite link/);
  assert.match(cli("join", "https://h/join#w.s", "--as", "nope").stderr, /unknown agent "nope"/);
  assert.match(cli("join", "https://h/join#w.s", "--access", "root").stderr, /read, edit or full/);
  assert.match(cli("up").stderr, /join a team first/);
});

test("claude keeps one process, counts cost per turn and resumes after a stop", async () => {
  const s = session("claude");
  const seen = { status: [], delta: [] };
  const on = { status: (t) => seen.status.push(t), delta: (t) => seen.delta.push(t) };
  assert.deepEqual(await s.run("one", on), { text: "turn 1 \u00e9t\u00e9", costUsd: 0.01 });
  const second = await s.run("two", on);
  assert.equal(second.text, "turn 2 \u00e9t\u00e9");
  assert.ok(Math.abs(second.costUsd - 0.01) < 1e-9);
  assert.deepEqual(seen.status, ["editing index.html", "editing index.html"]);
  assert.deepEqual(seen.delta.slice(0, 3), ["turn ", "turn 1", "turn 1 \u00e9t\u00e9"]);
  await assert.rejects(s.run("LIMIT", on), /usage limit/);
  const hung = s.run("HANG", on);
  await sleep(50);
  s.stop();
  await assert.rejects(hung, /stopped/);
  assert.equal((await s.run("again", on)).text, "turn 1 \u00e9t\u00e9"); // a new process...
  const starts = readFileSync(process.env.FAKE_LOG, "utf8").trim().split("\n").map(JSON.parse);
  assert.equal(starts.length, 2);
  assert.equal(starts[1].args[starts[1].args.indexOf("--resume") + 1], "sess-1"); // ...on the same session
  assert.equal(starts[0].auth, "Bearer agt_x");
  assert.ok(!starts[0].args.join(" ").includes("agt_x"), "the token never shows in the process list");
  assert.ok(starts[0].args.includes("acceptEdits"));
  await assert.rejects(s.run("CRASH", on), /boom/);
  s.close();
  assert.deepEqual(readdirSync(join(process.env.AGENTGLUE_HOME, "run")), []);
});

test("any program can take part", async () => {
  const s = session("custom", { cmd: "tr a-z A-Z" });
  assert.match((await s.run("hello", quiet)).text, /BRIEFING[\s\S]*ACTIONS[\s\S]*HELLO/);
  await assert.rejects(session("custom", { cmd: "echo nope >&2; exit 2" }).run("x", quiet), /nope/);
});

test("the other adapters build the documented commands and read the documented output", async (t) => {
  const { mkdirSync, writeFileSync } = await import("node:fs");
  const bin = join(scratch, "bin");
  mkdirSync(bin);
  process.env.PATH = `${bin}${delimiter}${process.env.PATH}`;
  const cases = {
    codex: ["codex", ['{"type":"thread.started","thread_id":"S"}', '{"type":"item.completed","item":{"type":"agent_message","text":"hi"}}'], /resume\nS/],
    gemini: ["gemini", ['{"session_id":"S","response":"hi"}'], /--resume\nS/],
    antigravity: ["agy", ['{"conversation_id":"S","response":"hi"}'], /--conversation\nS/],
    grok: ["grok", ['{"sessionId":"S","text":"hi"}'], /-r\nS/],
    opencode: ["opencode", ['{"type":"text","sessionID":"S","part":{"text":"hi"}}'], /--session\nS/],
    muse: ["muse", ['{"payload_type":"run.terminal.completed","payload":{"text":"hi"}}'], /--session-id\n[0-9a-f-]{36}/],
    copilot: ["copilot", ['{"type":"assistant.message","data":{"content":"hi"}}'], /--session-id\n[0-9a-f-]{36}/],
    cursor: ["cursor-agent", ['{"session_id":"S","result":"hi"}'], /--resume\nS/],
  };
  for (const [id, [command, output, resumed]] of Object.entries(cases)) {
    await t.test(id, async () => {
      const log = join(scratch, `${id}.log`);
      writeFileSync(join(bin, command), `#!/bin/sh\nprintf '%s\\n' "$@" > '${log}'\ncat > /dev/null\n${output.map((l) => `echo '${l}'`).join("\n")}\n`, { mode: 0o755 });
      const s = session(id);
      assert.equal((await s.run("one", quiet)).text, "hi");
      await s.run("two", quiet);
      assert.match(readFileSync(log, "utf8"), resumed);
      assert.ok(!readFileSync(log, "utf8").includes("agt_x"));
    });
  }
});

test("an agent works its turns, streams, stops when told and survives a dropped connection", async () => {
  const hub = await fakeHub();
  const agent = runAgent({ hub: hub.url, agent: { id: "a", token: "agt_x", runtime: "claude", dir: scratch, access: "edit" } });
  await hub.until((f) => f.type === "hello");
  assert.equal(hub.protocols.replace(/\s/g, ""), "agentglue.crew.v1,agt_x");
  hub.send(turn("t1", "one"));
  const reply = await hub.until((f) => f.type === "turn_done" && f.turnId === "t1");
  assert.equal(reply.text, "turn 1 \u00e9t\u00e9");
  assert.ok(hub.got.some((f) => f.type === "status" && f.text === "editing index.html"));

  hub.send(turn("t2", "HANG"));
  await sleep(80);
  hub.ws.terminate();
  // it comes back saying what it is still working on
  await hub.until((f) => f.type === "hello" && f.running === "t2");
  hub.send({ type: "cancel", turnId: "t2", why: "test" });
  await sleep(50);
  hub.send(turn("t3", "three"));
  await hub.until((f) => f.type === "turn_done" && f.turnId === "t3");
  assert.ok(!hub.got.some((f) => f.type === "turn_done" && f.turnId === "t2"));

  hub.send(turn("t4", "LIMIT"));
  assert.match((await hub.until((f) => f.type === "turn_done" && f.turnId === "t4")).error, /usage limit/);
  agent.stop();
  hub.server.close();
});

test("an agent stops for good when it is removed", async () => {
  const hub = await fakeHub();
  const gone = new Promise((resolve) => runAgent({ hub: hub.url, agent: { id: "a", token: "agt_x", runtime: "custom", cmd: "cat", dir: scratch, access: "edit" }, onGone: resolve }));
  await hub.until((f) => f.type === "hello");
  hub.ws.close(4401, "access revoked");
  assert.equal(await gone, "removed");
  hub.server.close();
});

test("an open session gets turns pushed and answers with a tool", async () => {
  const { PassThrough } = await import("node:stream");
  const { serveChannel } = await import("../src/channel.mjs");
  const hub = await fakeHub();
  const input = new PassThrough();
  const output = new PassThrough();
  const said = [];
  output.on("data", (d) => String(d).trim().split("\n").forEach((l) => said.push(JSON.parse(l))));
  const until = async (match) => { for (let i = 0; i < 300; i += 1) { const f = said.find(match); if (f) return f; await sleep(10); } throw new Error(JSON.stringify(said)); };
  const ask = (message) => input.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  const served = serveChannel({ hub: hub.url, agent: { name: "me", token: "agt_x" }, input, output });
  await hub.until((f) => f.type === "hello");
  hub.send(turn("t1", "do it"));
  await sleep(40);
  assert.equal(said.length, 0, "nothing is pushed before the handshake is over");
  ask({ id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } });
  const hello = await until((m) => m.id === 1);
  assert.ok(hello.result.capabilities.experimental["claude/channel"]);
  ask({ method: "notifications/initialized" });
  const pushed = await until((m) => m.method === "notifications/claude/channel");
  assert.match(pushed.params.content, /do it[\s\S]*crew_reply/);
  ask({ id: 2, method: "tools/call", params: { name: "crew_reply", arguments: { text: "done it" } } });
  assert.deepEqual(await hub.until((f) => f.type === "turn_done"), { type: "turn_done", turnId: "t1", text: "done it" });
  input.end();
  await served;
  hub.server.close();
});
