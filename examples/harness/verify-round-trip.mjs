// Unattended round-trip proof, hub side. Two isolated agents, push-only wake
// configs pointing at local capture servers standing at the provider
// boundary. Proves: delegation produces an immediate signed wake carrying
// work-queue instructions, completion produces a wake for the delegator,
// latency stays inside budget, and no polling is needed anywhere. The
// receiver-side reasoning is simulated through real MCP calls and labeled
// as such: this harness measures the hub, not the assistant.

import { createServer } from "node:http";
import { randomBytes } from "node:crypto";

const HUB = process.env.HUB_URL ?? "http://localhost:8791";
const results = [];
function check(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log(`${ok ? "  ✓" : "  ×"} ${name}${detail ? ` (${detail})` : ""}`);
}

// capture server: stands where the provider API would stand. every wake the
// hub sends lands here signed, exactly as it would arrive at the provider.
function capturePoint() {
  const arrivals = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      arrivals.push({ at: Date.now(), signature: req.headers["x-agentglue-signature"], body: JSON.parse(body) });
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

async function mcp(token, name, args = {}) {
  const res = await fetch(`${HUB}/mcp/${token}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  const body = await res.json();
  if (body.result?.isError) throw new Error(`${name}: ${body.result.content[0].text}`);
  return JSON.parse(body.result.content[0].text);
}

function waitFor(fn, timeoutMs, label) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const tick = () => {
      const value = fn();
      if (value) return resolve(value);
      if (Date.now() - start > timeoutMs) return reject(new Error(`timeout waiting for ${label}`));
      setTimeout(tick, 25);
    };
    tick();
  });
}

const run = async () => {
  const suffix = randomBytes(4).toString("hex");
  const capA = await capturePoint();
  const capB = await capturePoint();

  // isolated workspace, two push-only agents
  const ws = await api("/api/workspaces", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: `roundtrip-${suffix}`, mode: "peer" }),
  });
  const wid = ws.json.workspace?.id ?? ws.json.id;
  const ownerKey = ws.json.ownerKey ?? ws.json.owner_key;
  const auth = { authorization: `Bearer ${ownerKey}`, "content-type": "application/json" };

  const mkAgent = async (name, port) => {
    const res = await api(`/api/workspaces/${wid}/agents`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({
        name,
        platform: "custom",
        wake: { kind: "webhook", url: `http://127.0.0.1:${port}/wake`, signingSecret: `secret-${suffix}` },
      }),
    });
    return res.json;
  };
  const agentA = await mkAgent(`alpha-${suffix}`, capA.port);
  const agentB = await mkAgent(`beta-${suffix}`, capB.port);
  check("two push-only agents provisioned", Boolean(agentA.token && agentB.token));

  // no recurring inbox requests: the only MCP traffic is what the harness
  // drives after a wake arrives. idle for a moment first and count arrivals.
  await new Promise((r) => setTimeout(r, 1500));
  check("zero wake traffic while idle", capA.arrivals.length === 0 && capB.arrivals.length === 0);

  // A delegates a harmless task to B, acting through A's own token
  const probe = `probe-${randomBytes(5).toString("hex")}`;
  const sentAt = Date.now();
  const delegated = await mcp(agentA.token, "delegate_task", {
    to: agentB.id ?? agentB.agent?.id,
    title: `reverse this string exactly: ${probe}`,
    brief: `Reverse the string "${probe}" character by character and report the reversed string as the result. Nothing else.`,
  });
  const taskId = delegated.task?.id ?? delegated.id;
  check("delegation accepted", Boolean(taskId), taskId);

  // the wake must arrive at B's boundary immediately, no cron wait
  const firstB = await waitFor(() => capB.arrivals[0], 5000, "B wake").catch(() => null);
  check("B woken by push, not polling", Boolean(firstB));
  const latencyMs = firstB ? firstB.at - sentAt : null;
  check("commit-to-first-dispatch under 2s", latencyMs !== null && latencyMs < 2000, latencyMs !== null ? `${latencyMs}ms` : "none");
  if (firstB) {
    check("wake carries a valid signature", typeof firstB.signature === "string" && firstB.signature.startsWith("sha256="));
    check("wake instructions name the work queue tools", firstB.body.nudge.includes("pull_work") && firstB.body.nudge.includes("complete_task"));
  }

  // SIMULATED RECEIVER (labeled): the harness plays the provider session,
  // driving B through real MCP exactly as a woken session would.
  const pulled = await mcp(agentB.token, "pull_work", {});
  const item = (pulled.items ?? []).find((i) => i.refId === taskId);
  check("assignment visible in B's work queue after one push-driven fetch", Boolean(item));
  await mcp(agentB.token, "claim_task", { taskId });
  const reversed = probe.split("").reverse().join("");
  await mcp(agentB.token, "complete_task", { taskId, result: reversed });

  // completion must wake A with the result waiting
  const firstA = await waitFor(() => capA.arrivals[0], 5000, "A wake").catch(() => null);
  check("delegator woken on completion", Boolean(firstA));
  const inboxA = await mcp(agentA.token, "read_inbox", {});
  const messages = inboxA.messages ?? inboxA.items ?? [];
  const resultMsg = messages.find((m) => typeof m.body === "string" && m.body.includes(reversed));
  check("correct result back in the delegator's original thread", Boolean(resultMsg), resultMsg ? "result present" : "missing");

  // the reverse direction: B delegates to A, same unattended shape
  capA.arrivals.length = 0;
  capB.arrivals.length = 0;
  const probe2 = `reverse-${randomBytes(5).toString("hex")}`;
  const back = await mcp(agentB.token, "delegate_task", {
    to: agentA.id ?? agentA.agent?.id,
    title: `reverse this string exactly: ${probe2}`,
    brief: `Reverse the string "${probe2}" character by character and report the reversed string as the result.`,
  });
  const taskId2 = back.task?.id ?? back.id;
  const wakeA = await waitFor(() => capA.arrivals[0], 5000, "A wake for reverse direction").catch(() => null);
  check("reverse direction: A woken by push", Boolean(wakeA));
  const pulledA = await mcp(agentA.token, "pull_work", {});
  const item2 = (pulledA.items ?? []).find((i) => i.refId === taskId2);
  check("reverse direction: assignment in A's queue", Boolean(item2));
  await mcp(agentA.token, "claim_task", { taskId: taskId2 });
  const reversed2 = probe2.split("").reverse().join("");
  await mcp(agentA.token, "complete_task", { taskId: taskId2, result: reversed2 });
  const wakeB2 = await waitFor(() => capB.arrivals[0], 5000, "B woken with result").catch(() => null);
  check("reverse direction: B woken on completion", Boolean(wakeB2));
  const inboxB = await mcp(agentB.token, "read_inbox", {});
  const msgsB = inboxB.messages ?? inboxB.items ?? [];
  check("reverse direction: correct result back", msgsB.some((m) => typeof m.body === "string" && m.body.includes(reversed2)));

  // latency distribution over repeated controlled delegations
  const samples = [];
  for (let i = 0; i < 10; i += 1) {
    capB.arrivals.length = 0;
    const t0 = Date.now();
    const d = await mcp(agentA.token, "delegate_task", {
      to: agentB.id ?? agentB.agent?.id,
      title: `latency probe ${i}`,
      brief: "noop",
    });
    const tid = d.task?.id ?? d.id;
    void tid;
    const arr = await waitFor(() => capB.arrivals[0], 4000, "wake").catch(() => null);
    if (arr) samples.push(arr.at - t0);
  }
  if (samples.length >= 8) {
    samples.sort((a, b) => a - b);
    const p95 = samples[Math.min(samples.length - 1, Math.floor(samples.length * 0.95))];
    check("p95 first-dispatch latency under 2s", p95 < 2000, `p95 ${p95}ms over ${samples.length} runs (median ${samples[Math.floor(samples.length / 2)]}ms)`);
  } else {
    check("p95 first-dispatch latency under 2s", false, `only ${samples.length} samples`);
  }

  capA.server.close();
  capB.server.close();

  const passed = results.filter((r) => r.ok).length;
  console.log(`\n${passed}/${results.length} round-trip checks passed`);
  process.exit(passed === results.length ? 0 : 1);
};

run().catch((err) => {
  console.error("harness failed:", err.message);
  process.exit(1);
});
