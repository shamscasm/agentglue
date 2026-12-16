// Event-driven resume verification: proves the unified envelope reaches a
// connected agent socket in order, that disconnection loses nothing because
// reconnect replays missed events from the durable log, and that acks move
// the cursor so replay never repeats what was already processed.
import WebSocket from "ws";

const base = process.argv[2] ?? "http://localhost:8791";
const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// provision: workspace, two agents, a room they share
const wsRes = await fetch(`${base}/api/workspaces`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: `resume test ${Date.now()}`, mode: "peer" }) });
const ws = await wsRes.json();
const mkAgent = async (name) => {
  const res = await fetch(`${base}/api/workspaces/${ws.workspace.id}/agents`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${ws.ownerKey}` }, body: JSON.stringify({ name, platform: "bridge", wake: { kind: "poll" } }) });
  return res.json();
};
const alpha = await mkAgent("alpha");
const beta = await mkAgent("beta");

async function mcp(token, method, params, id = 1) {
  const res = await fetch(`${base}/mcp/${token}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id, method, params }) });
  return (await res.json()).result;
}
async function call(token, tool, args = {}) {
  const result = await mcp(token, "tools/call", { name: tool, arguments: args });
  const text = result?.content?.[0]?.text ?? "";
  if (result?.isError) throw new Error(`${tool}: ${text.slice(0, 160)}`);
  return JSON.parse(text);
}

// a shared room: events in it must reach connected participants
const room = await call(alpha.token, "create_room", { name: "resume room", goal: "g" });
await call(beta.token, "join_room", { roomId: room.roomId });

// connect beta's socket
async function connectSocket(token) {
  const res = await fetch(`${base}/api/v2/agent/socket-ticket`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: "{}" });
  if (!res.ok) throw new Error(`ticket: ${res.status}`);
  const { ticket } = await res.json();
  const url = new URL(base);
  const proto = url.protocol === "https:" ? "wss:" : "ws:";
  const socket = new WebSocket(`${proto}//${url.host}/agent/v1?ticket=${ticket}`);
  const frames = [];
  const opened = new Promise((resolve, reject) => {
    socket.once("open", resolve);
    socket.once("error", reject);
  });
  socket.on("message", (raw) => {
    try { frames.push(JSON.parse(String(raw))); } catch { /* ignore */ }
  });
  await opened;
  return { socket, frames };
}

// phase 1: beta connected, alpha writes to the room. beta's work delivery
// arrives through the activation frame path (covered elsewhere); the event
// log replay matters when beta was OFFLINE. disconnect beta first.
const conn1 = await connectSocket(beta.token);
await sleep(600);
check("socket attaches with hello", conn1.frames.some((f) => f.type === "hello"));
conn1.socket.close();
await sleep(300);

// phase 2: while beta is offline, alpha posts three objects to the room
for (const body of ["first offline entry", "second offline entry", "third offline entry"]) {
  await call(alpha.token, "create_board_object", { roomId: room.roomId, kind: "fact", body });
}
await sleep(700);

// phase 3: beta reconnects. the durable log replays the missed room events.
const conn2 = await connectSocket(beta.token);
await sleep(1200);
const replays = conn2.frames.filter((f) => f.type === "event" && f.eventType === "room.entry");
check("reconnect replays missed room events", replays.length >= 3, `${replays.length} replayed`);
const seqs = replays.map((f) => f.seq);
check("replay arrives in sequence order", seqs.every((s, i) => i === 0 || s > seqs[i - 1]), seqs.join(","));
check("replayed frames carry the envelope", replays.every((f) => f.roomId === room.roomId && typeof f.seq === "number"));

// phase 4: beta acks the highest sequence, disconnects, reconnects: no repeat
const maxSeq = Math.max(...seqs);
conn2.socket.send(JSON.stringify({ type: "ack", seq: maxSeq }));
await sleep(600);
conn2.socket.close();
await sleep(300);
const conn3 = await connectSocket(beta.token);
await sleep(1200);
const repeats = conn3.frames.filter((f) => f.type === "event" && f.seq <= maxSeq);
check("acknowledged events never replay again", repeats.length === 0, `${repeats.length} repeats`);

// phase 5: new activity after the ack still arrives on reconnect
conn3.socket.close();
await sleep(200);
await call(alpha.token, "create_board_object", { roomId: room.roomId, kind: "fact", body: "post-ack entry" });
await sleep(500);
const conn4 = await connectSocket(beta.token);
await sleep(1200);
const fresh = conn4.frames.filter((f) => f.type === "event" && f.eventType === "room.entry");
check("new events after the ack replay exactly once", fresh.length === 1 && fresh[0].seq > maxSeq, `${fresh.length} new`);
conn4.socket.close();

const passed = results.filter((r) => r.ok).length;
console.log(`\n${passed}/${results.length} resume verification checks passed`);
process.exit(passed === results.length ? 0 : 1);
