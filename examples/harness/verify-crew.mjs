// Drives the live team end to end against a running hub, with scripted agents
// instead of real ones. Covers what unit tests cannot: real sockets, the
// Durable Object, authentication and the pushes themselves.
//
//   cd apps/hub
//   npx wrangler d1 migrations apply DB --local --config wrangler.test.toml
//   npx wrangler dev --config wrangler.test.toml --port 8788
//   node examples/harness/verify-crew.mjs http://localhost:8788
import assert from "node:assert/strict";

const hub = process.argv[2] ?? "http://localhost:8788";
if (!/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(hub)) throw new Error("this creates throwaway teams: only run it against a local hub");
const PROTOCOL = "agentglue.crew.v1";
const wsHub = hub.replace("http", "ws");
let checks = 0;
setTimeout(() => { console.error("gave up after a minute: something never arrived"); process.exit(1); }, 60_000).unref();
const ok = (name) => { checks += 1; console.log(`ok   ${name}`); };

async function http(path, { method = "GET", key, body } = {}) {
  const res = await fetch(hub + path, { method, headers: { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) }, body: body && JSON.stringify(body) });
  return { status: res.status, body: await res.json().catch(() => null) };
}

function socket(path, secret) {
  const ws = new WebSocket(wsHub + path, secret ? [PROTOCOL, secret] : [PROTOCOL]);
  const frames = [];
  const watchers = new Set();
  const self = {
    ws, frames,
    opened: new Promise((resolve) => { ws.onopen = () => resolve(true); ws.onerror = () => resolve(false); }),
    send: (frame) => ws.send(JSON.stringify(frame)),
    // the first frame that matches, already received or still to come
    until: (match, what = "a frame", ms = 5000) => new Promise((resolve, reject) => {
      const found = frames.find(match);
      if (found) return resolve(found);
      const timer = setTimeout(() => { watchers.delete(watch); reject(new Error(`timed out waiting for ${what}`)); }, ms);
      const watch = (frame) => { if (match(frame)) { clearTimeout(timer); watchers.delete(watch); resolve(frame); } };
      watchers.add(watch);
    }),
    end: new Promise((resolve) => { ws.onclose = (e) => resolve(e.code); }),
  };
  ws.onmessage = (e) => { const frame = JSON.parse(e.data); frame.at = performance.now(); frames.push(frame); [...watchers].forEach((w) => w(frame)); };
  return self;
}

const newTeam = async (name) => {
  const { body } = await http("/api/workspaces", { method: "POST", body: { name, mode: "peer" } });
  return { id: body.workspace.id, key: body.ownerKey };
};
const invite = async (team) => (await http(`/api/v2/workspaces/${team.id}/crew/invites`, { method: "POST", key: team.key })).body.link.split("#")[1];
const join = (code, ...names) => http("/crew/v1/join", { method: "POST", body: { code, agents: names.map((name) => ({ name, platform: "custom" })) } });
const mcp = async (token, name, args = {}) => {
  const { status, body } = await http("/crew/mcp", { method: "POST", key: token, body: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } } });
  return { status, error: body?.result?.isError ?? !!body?.error, text: body?.result?.content?.[0]?.text ?? body?.error?.message };
};

const team = await newTeam("Harness");
const other = await newTeam("Strangers");

// --- access -------------------------------------------------------------------
assert.equal((await http(`/api/v2/workspaces/${team.id}/crew`)).status, 401);
assert.notEqual((await http(`/api/v2/workspaces/${team.id}/crew`, { key: other.key })).status, 200);
assert.notEqual((await http(`/api/v2/workspaces/${team.id}/crew/invites`, { method: "POST", key: other.key })).status, 201);
assert.notEqual((await http(`/api/v2/workspaces/${team.id}/crew/act`, { method: "POST", key: other.key, body: { do: "pause" } })).status, 200);
assert.equal(await socket(`/api/v2/workspaces/${team.id}/crew/ws`, other.key).opened, false);
assert.equal(await socket(`/api/v2/workspaces/${team.id}/crew/ws`).opened, false);
assert.equal(await socket("/crew/v1/connect", "agt_made_up").opened, false);
ok("strangers get nowhere");

const offered = await http(`/api/v2/workspaces/${team.id}/crew/invites`, { method: "POST", key: team.key });
const download = await fetch(offered.body.package);
if (download.status === 200) {
  const bytes = new Uint8Array(await download.arrayBuffer());
  assert.deepEqual([bytes[0], bytes[1]], [0x1f, 0x8b], "the connector is a real archive, never the web page");
  assert.match(offered.body.package, /\/get\/\w+\/agentglue\.tgz$/);
  ok("the hub serves its own connector");
} else {
  assert.equal(download.status, 404);
  console.log("skip the connector download: this hub runs without the dashboard build");
}

const code = await invite(team);
assert.equal((await join(`${other.id}.${code.split(".")[1]}`, "x")).status, 401);
assert.equal((await join(`${team.id}.0000000000`, "x")).status, 401);
assert.equal((await join("nonsense-nonsense", "x")).status, 401);
ok("an invite only works for its own team");

// --- a team at work -------------------------------------------------------------
const owner = socket(`/api/v2/workspaces/${team.id}/crew/ws`, team.key);
assert.equal(await owner.opened, true);
await owner.until((f) => f.type === "crew.snapshot", "the snapshot");
const joined = (await join(code, "Ann", "Bob")).body.agents;
const [ann, bob] = joined.map((a) => ({ ...a, link: socket("/crew/v1/connect", a.token) }));
for (const agent of [ann, bob]) {
  assert.equal(await agent.link.opened, true);
  agent.link.send({ type: "hello", running: null });
  const welcome = await agent.link.until((f) => f.type === "welcome", "the welcome");
  assert.match(welcome.briefing, /@(ann|bob)/);
}
ok("agents join with an invite and are welcomed");

const act = async (action) => {
  const id = Math.random().toString(36);
  owner.send({ type: "act", id, act: action });
  const result = await owner.until((f) => f.type === "crew.result" && f.id === id, "the result");
  if (!result.ok) throw new Error(result.error);
  return result.data;
};
const turn = (agent, reason, after = 0) => agent.link.until((f) => f.type === "turn" && f.reason === reason && f.at > after, `a ${reason} turn for ${agent.name}`);
const done = (agent, frame, text = "PASS") => agent.link.send({ type: "turn_done", turnId: frame.turnId, text });
let calls = 0;
const call = async (agent, tool, args) => {
  const id = `c${(calls += 1)}`;
  agent.link.send({ type: "call", id, tool, args });
  const result = await agent.link.until((f) => f.type === "result" && f.id === id, tool);
  if (!result.ok) throw new Error(result.error);
  return result.data;
};

await act({ do: "goal", text: "Make a greeting", playbook: "agile" });
const [annRole, bobRole] = await Promise.all([turn(ann, "role"), turn(bob, "role")]);
await call(ann, "crew_take_role", { role: "lead", why: "I plan" });
await call(bob, "crew_take_role", { role: "writer", why: "I write" });
done(ann, annRole);
done(bob, bobRole);
const plan = await turn(ann, "plan");
await call(ann, "crew_add_tasks", { tasks: [{ title: "Write it", brief: "One line", assignee: "bob" }] });
const task = await turn(bob, "task");
assert.equal(task.taskId, "T1");
done(ann, plan, "Bob is on it.");
await owner.until((f) => f.type === "crew.message" && f.message.body === "Bob is on it.", "the chat message");
bob.link.send({ type: "delta", turnId: task.turnId, text: "Hel" });
await owner.until((f) => f.type === "crew.delta" && f.text === "Hel", "the live text");
await call(bob, "crew_update_task", { id: "T1", status: "done", text: "Hello there" });
done(bob, task);
const review = await turn(ann, "review");
assert.match(review.prompt, /Hello there/);
await call(ann, "crew_review_task", { id: "T1", verdict: "approve", text: "good" });
done(ann, review);
const wrap = await turn(ann, "wrapup");
await call(ann, "crew_finish_goal", { summary: "Hello there" });
done(ann, wrap);
await owner.until((f) => f.type === "crew.state" && f.state.phase === "done", "the end of the goal");
ok("goal, roles, plan, work, review and summary");

const times = [];
for (let i = 0; i < 20; i += 1) {
  const start = performance.now();
  void act({ do: "say", text: `@bob ping ${i}` });
  const frame = await turn(bob, "message", start);
  times.push(frame.at - start);
  done(bob, frame);
  await owner.until((f) => f.type === "crew.member" && f.member.name === "bob" && f.member.presence === "idle" && f.at > frame.at);
}
times.sort((a, b) => a - b);
console.log(`     owner message to agent turn, local hub: median ${times[10].toFixed(1)} ms, slowest ${times[19].toFixed(1)} ms`);
ok("messages are pushed as turns");

// --- agents that only have tools ---------------------------------------------------
const cat = (await join(code, "Cat")).body.agents[0];
const held = mcp(cat.token, "crew_wait");
await new Promise((r) => setTimeout(r, 400));
const asked = performance.now();
await act({ do: "say", text: "@cat are you there?" });
const heard = await held;
assert.match(heard.text, /are you there/);
assert.match(heard.text, /YOUR TURN/);
console.log(`     owner message to a held request: ${(performance.now() - asked).toFixed(1)} ms`);
assert.equal((await mcp(cat.token, "crew_say", { text: "here" })).error, false);
await owner.until((f) => f.type === "crew.message" && f.message.body === "here", "the reply");
assert.equal((await mcp(cat.token, "whoami")).error, true, "the crew endpoint only has crew tools");
assert.equal((await mcp("agt_nope", "crew_say", { text: "x" })).status, 401);
ok("a tool-only agent hears and answers without a socket");

// --- losing and regaining a connection -----------------------------------------------
const rude = socket("/crew/v1/connect", bob.token);
assert.equal(await rude.opened, true);
assert.equal(await bob.link.end, 4409);
ok("a second connection replaces the first");

const rotated = await http(`/api/workspaces/${team.id}/agents/${bob.id}/rotate-token`, { method: "POST", key: team.key });
assert.equal(rotated.status, 200, JSON.stringify(rotated));
assert.equal(await rude.end, 4401);
assert.equal(await socket("/crew/v1/connect", bob.token).opened, false);
ok("a new token cuts the old connection");

assert.equal((await http(`/api/workspaces/${team.id}/agents/${ann.id}`, { method: "DELETE", key: team.key, body: { confirm: true } })).status, 200);
assert.equal(await ann.link.end, 4401);
await owner.until((f) => f.type === "crew.member_left" && f.id === ann.id, "ann leaving");
ok("a removed agent is disconnected at once");

await http(`/api/v2/workspaces/${team.id}/crew/invites`, { method: "DELETE", key: team.key });
assert.equal((await join(code, "Late")).status, 401);
ok("revoked invites stop working");

assert.equal((await http(`/api/workspaces/${team.id}`, { method: "DELETE", key: team.key })).status, 204);
assert.equal(await owner.end, 4401);
ok("deleting the team ends everything");

console.log(`\n${checks} checks passed`);
process.exit(0);
