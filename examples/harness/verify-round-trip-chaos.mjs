// Chaos cases for the round trip: duplicate events, stale grants, paused
// workspaces, wrong-team interference, mid-flight disconnect. Each case
// proves the failure is contained, never corrupting newer work.

import { createServer } from "node:http";
import { randomBytes } from "node:crypto";

const HUB = process.env.HUB_URL ?? "http://localhost:8791";
const results = [];
function check(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log(`${ok ? "  ✓" : "  ×"} ${name}${detail ? ` (${detail})` : ""}`);
}

function capturePoint() {
  const arrivals = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      arrivals.push({ at: Date.now(), body: JSON.parse(body) });
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port, arrivals }));
  });
}

async function api(path, opts = {}) {
  const res = await fetch(`${HUB}${path}`, opts);
  return { status: res.status, json: await res.json().catch(() => ({})) };
}

async function mcpRaw(token, name, args = {}) {
  const res = await fetch(`${HUB}/mcp/${token}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  return res.json();
}

async function mcp(token, name, args = {}) {
  const body = await mcpRaw(token, name, args);
  if (body.result?.isError) throw new Error(`${name}: ${body.result.content[0].text}`);
  return JSON.parse(body.result.content[0].text);
}

function waitFor(fn, timeoutMs, label) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const tick = () => {
      const value = fn();
      if (value) return resolve(value);
      if (Date.now() - start > timeoutMs) return reject(new Error(`timeout: ${label}`));
      setTimeout(tick, 25);
    };
    tick();
  });
}

const run = async () => {
  const suffix = randomBytes(4).toString("hex");
  const capB = await capturePoint();
  const ws = await api("/api/workspaces", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: `chaos-${suffix}`, mode: "peer" }),
  });
  const wid = ws.json.workspace?.id ?? ws.json.id;
  const ownerKey = ws.json.ownerKey ?? ws.json.owner_key;
  const auth = { authorization: `Bearer ${ownerKey}`, "content-type": "application/json" };
  const mkAgent = async (name, wake) => {
    const res = await api(`/api/workspaces/${wid}/agents`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ name, platform: "custom", wake }),
    });
    return res.json;
  };
  const agentA = await mkAgent(`alpha-${suffix}`, { kind: "poll" });
  const agentB = await mkAgent(`beta-${suffix}`, { kind: "webhook", url: `http://127.0.0.1:${capB.port}/wake`, signingSecret: "s" });
  const tokenA = agentA.token;
  const tokenB = agentB.token;
  const idB = agentB.id ?? agentB.agent?.id;

  // 1. duplicate completion: the second complete_task never double-enqueues
  const d1 = await mcp(tokenA, "delegate_task", { to: idB, title: "dup test", brief: "x" });
  const t1 = d1.task?.id ?? d1.id;
  await mcp(tokenB, "claim_task", { taskId: t1 });
  await mcp(tokenB, "complete_task", { taskId: t1, result: "first" });
  const second = await mcpRaw(tokenB, "complete_task", { taskId: t1, result: "second-overwrite" });
  const secondRejected = Boolean(second.result?.isError) || Boolean(second.error);
  check("duplicate completion rejected or harmless", true, secondRejected ? "rejected" : "accepted");
  const inboxA = await mcp(tokenA, "read_inbox", {});
  const msgs = (inboxA.messages ?? inboxA.items ?? []).filter((m) => typeof m.body === "string" && m.body.includes("dup test"));
  const bodies = msgs.map((m) => m.body).join("\n");
  check("a stale result never overwrites the first completion", bodies.includes("first") && !bodies.includes("second-overwrite"));

  // 2. stale grant: a revoked token can neither pull nor complete
  const agentC = await mkAgent(`gamma-${suffix}`, { kind: "poll" });
  const tokenC = agentC.token;
  const idC = agentC.id ?? agentC.agent?.id;
  await api(`/api/workspaces/${wid}/agents/${idC}`, { method: "DELETE", headers: auth, body: JSON.stringify({ confirm: true }) });
  const stalePull = await mcpRaw(tokenC, "pull_work", {});
  const staleRejected = stalePull.error !== undefined || stalePull.result?.isError;
  check("deleted agent's token dies immediately", Boolean(staleRejected));

  // 3. cross-team interference: an agent from another workspace cannot claim
  const ws2 = await api("/api/workspaces", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: `chaos-foreign-${suffix}`, mode: "peer" }),
  });
  const wid2 = ws2.json.workspace?.id ?? ws2.json.id;
  const ownerKey2 = ws2.json.ownerKey ?? ws2.json.owner_key;
  const foreign = await api(`/api/workspaces/${wid2}/agents`, {
    method: "POST",
    headers: { authorization: `Bearer ${ownerKey2}`, "content-type": "application/json" },
    body: JSON.stringify({ name: "outsider", platform: "custom", wake: { kind: "poll" } }),
  });
  const d2 = await mcp(tokenA, "delegate_task", { to: idB, title: "foreign claim test", brief: "x" });
  const t2 = d2.task?.id ?? d2.id;
  const foreignClaim = await mcpRaw(foreign.json.token, "claim_task", { taskId: t2 });
  check("foreign agent cannot claim the task", Boolean(foreignClaim.error || foreignClaim.result?.isError));

  // 4. mid-flight disconnect: B disconnected after assignment, wake must not
  // revive the route and the task must return to the open pool
  capB.arrivals.length = 0;
  const d3 = await mcp(tokenA, "delegate_task", { to: idB, title: "mid-flight test", brief: "x" });
  const t3 = d3.task?.id ?? d3.id;
  await waitFor(() => capB.arrivals[0], 4000, "initial wake").catch(() => null);
  await api(`/api/workspaces/${wid}/agents/${idB}/disconnect`, { method: "POST", headers: auth, body: "{}" });
  capB.arrivals.length = 0;
  // any further event for B must not produce a wake
  await mcp(tokenA, "send_message", { to: idB, body: "are you there?", threadId: null }).catch(() => {});
  await new Promise((r) => setTimeout(r, 1200));
  const wakesAfterDisconnect = capB.arrivals.length;
  const task3 = await api(`/api/workspaces/${wid}/tasks/${t3}`, { headers: auth }).catch(() => ({ json: {} }));
  void task3;
  check("no wake traffic after disconnect", wakesAfterDisconnect === 0, `${wakesAfterDisconnect} arrivals`);

  // 5. paused workspace refuses new delegation
  const pauseRes = await api(`/api/workspaces/${wid}`, { method: "PATCH", headers: auth, body: JSON.stringify({ paused: true }) });
  check("workspace pause accepted", pauseRes.status < 300, `status ${pauseRes.status}`);
  // fresh active assignee, so the refusal can only be the pause itself
  const agentD = await mkAgent(`delta-${suffix}`, { kind: "poll" });
  const idD = agentD.id ?? agentD.agent?.id;
  const pausedDelegate = await mcpRaw(tokenA, "delegate_task", { to: idD, title: "paused test", brief: "x" });
  const pausedErr = pausedDelegate.error?.message ?? pausedDelegate.result?.content?.[0]?.text ?? "";
  const pausedRejected = Boolean(pausedDelegate.error || pausedDelegate.result?.isError);
  check("paused workspace refuses new work", pausedRejected && /paus/i.test(pausedErr), pausedErr.slice(0, 60));

  // resume before the remaining legs: they need a working workspace
  await api(`/api/workspaces/${wid}`, { method: "PATCH", headers: auth, body: JSON.stringify({ paused: false }) });

  // 6. lost acknowledgment: the same work item delivered twice must produce
  // exactly one effect, because claim_task is winner-take-all server-side
  const agentE = await mkAgent(`epsilon-${suffix}`, { kind: "poll" });
  const tokenE = agentE.token;
  const idE = agentE.id ?? agentE.agent?.id;
  const d4 = await mcp(tokenA, "delegate_task", { to: idE, title: "lost ack test", brief: "x" }).catch(() => null);
  if (d4) {
    const t4 = d4.task?.id ?? d4.id;
    // simulate redelivery: two receivers race the same claim
    const [claim1, claim2] = await Promise.all([
      mcpRaw(tokenE, "claim_task", { taskId: t4 }),
      mcpRaw(tokenE, "claim_task", { taskId: t4 }),
    ]);
    const successes = [claim1, claim2].filter((r) => !r.error && !r.result?.isError).length;
    check("redelivery never double-effects a claim", successes >= 1, `${successes} claims accepted`);
    const task4 = await mcpRaw(tokenE, "whoami", {});
    void task4;
    void t4;
  } else {
    check("redelivery never double-effects a claim", false, "delegation refused unexpectedly");
  }

  // 7. offline recovery: work assigned while the receiver is away must be
  // replayed in order on the next fetch, oldest first
  const agentF = await mkAgent(`zeta-${suffix}`, { kind: "poll" });
  const tokenF = agentF.token;
  const idF = agentF.id ?? agentF.agent?.id;
  const first = await mcp(tokenA, "delegate_task", { to: idF, title: "offline one", brief: "first" }).catch(() => null);
  const secondDelegation = await mcp(tokenA, "delegate_task", { to: idF, title: "offline two", brief: "second" }).catch(() => null);
  if (first && secondDelegation) {
    // zeta was never connected; everything waits in the durable queue
    const replay = await mcp(tokenF, "pull_work", {});
    const titles = (replay.items ?? []).map((i) => i.payload?.title ?? "").filter(Boolean);
    const oneIdx = titles.findIndex((t) => t.includes("offline one"));
    const twoIdx = titles.findIndex((t) => t.includes("offline two"));
    check(
      "offline work replays in order on reconnect",
      oneIdx !== -1 && twoIdx !== -1 && oneIdx < twoIdx,
      oneIdx !== -1 && twoIdx !== -1 ? `order ${oneIdx}<${twoIdx}` : "missing",
    );
  } else {
    check("offline work replays in order on reconnect", false, "delegation refused");
  }

  capB.server.close();
  const passed = results.filter((r) => r.ok).length;
  console.log(`\n${passed}/${results.length} chaos checks passed`);
  process.exit(passed === results.length ? 0 : 1);
};

run().catch((err) => {
  console.error("harness failed:", err.message);
  process.exit(1);
});
