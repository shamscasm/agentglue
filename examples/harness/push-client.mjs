#!/usr/bin/env node
// Reference push receiver for the ticket 03A gate. NOT evidence of any
// provider integration: this is a test application proving the hub's socket
// transport with two independent Node processes.
//
// Behavior contract:
// - zero polling while idle: no pull_work calls arrive without a hint
// - on a work.available hint: hint.received, then pull_work, claim before
//   work, complete with a result, never reply in chat
// - reconnect with jittered backoff; on reconnect, reconcile once with a
//   single pull_work for anything missed while offline
//
// Usage: node examples/harness/push-client.mjs <base-url> <agent-token> [--echo]
// With --echo the client completes tasks with a fixed result string;
// otherwise it echoes the task title into the result.

const [baseUrl, token, ...flags] = process.argv.slice(2);
if (!baseUrl || !token) {
  console.error("usage: push-client.mjs <base-url> <agent-token> [--echo]");
  process.exit(2);
}
const echoMode = flags.includes("--echo");

const state = {
  hintsReceived: 0,
  pullCalls: 0,
  tasksCompleted: 0,
  reconnects: 0,
  socket: null,
  stopped: false,
};

// counters are exposed on stdout as single-line JSON events so the gate can
// tally them without parsing prose
function emit(event, data = {}) {
  process.stdout.write(JSON.stringify({ t: Date.now(), event, ...data }) + "\n");
}

async function rpc(method, params, id = 1) {
  const res = await fetch(`${baseUrl}/mcp/${token}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
  return res.json();
}

async function callTool(name, args) {
  const body = await rpc("tools/call", { name, arguments: args });
  if (body.result?.isError) throw new Error(`tool error in ${name}: ${body.result.content[0].text}`);
  return JSON.parse(body.result.content[0].text);
}

async function getTicket() {
  const res = await fetch(`${baseUrl}/api/v2/agent/socket-ticket`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: "{}",
  });
  if (!res.ok) throw new Error(`ticket failed: ${res.status}`);
  return (await res.json()).ticket;
}

// Serialized work loop: hints set a dirty flag and exactly one drain runs at
// a time. Hints arriving during a drain coalesce into one follow-up pull, so
// a burst of ten hints costs one or two pulls, never ten. This is how a real
// receiver should behave and it keeps the client inside rate limits.
let draining = false;
let dirty = false;

async function drain() {
  if (draining) return;
  draining = true;
  try {
    while (dirty) {
      dirty = false;
      state.pullCalls += 1;
      const work = await callTool("pull_work", {});
      const kinds = {};
      for (const it of work.items) kinds[it.kind] = (kinds[it.kind] ?? 0) + 1;
      emit("pull", { items: work.items.length, kinds });
      for (const item of work.items) {
        if (item.kind !== "task.assigned") continue;
        try {
          await callTool("ack_work", { itemId: item.id, phase: "fetched" });
          await callTool("claim_task", { taskId: item.refId });
          await callTool("ack_work", { itemId: item.id, phase: "picked_up" });
          const result = echoMode ? `echo:${item.refId}` : `done:${item.payload?.title ?? item.refId}`;
          await callTool("complete_task", { taskId: item.refId, result });
          state.tasksCompleted += 1;
          emit("completed", { taskId: item.refId });
        } catch (err) {
          emit("work-error", { itemId: item.id, error: err.message });
        }
      }
    }
  } finally {
    draining = false;
  }
}

// Debounce drains: a burst of hints (ten results landing in a second is
// normal) collapses into one pull instead of ten. A real receiver behaves
// this way; without it the client wastes its rate budget on redundant pulls.
let drainTimer = null;
function scheduleDrain() {
  dirty = true;
  if (drainTimer) return;
  drainTimer = setTimeout(() => {
    drainTimer = null;
    drain().catch((err) => emit("drain-error", { error: err.message }));
  }, 150);
}

async function handleHint(frame) {
  state.hintsReceived += 1;
  emit("hint", { itemId: frame.itemId });
  // acknowledge transport receipt first
  if (state.socket?.readyState === WebSocket.OPEN) {
    state.socket.send(JSON.stringify({ type: "hint.received", itemId: frame.itemId }));
  }
  scheduleDrain();
}

async function reconcile() {
  // exactly one drain on reconnect, for whatever was missed while offline
  emit("reconcile-start");
  dirty = true;
  if (drainTimer) {
    clearTimeout(drainTimer);
    drainTimer = null;
  }
  await drain();
}

function wsUrl(ticket) {
  const url = new URL(baseUrl);
  const proto = url.protocol === "https:" ? "wss:" : "ws:";
  return `${proto}//${url.host}/agent/v1?ticket=${ticket}`;
}

async function connect() {
  const ticket = await getTicket();
  const ws = new WebSocket(wsUrl(ticket));
  state.socket = ws;

  ws.addEventListener("message", async (event) => {
    let frame;
    try {
      frame = JSON.parse(String(event.data));
    } catch {
      return;
    }
    if (frame.type === "work.available") {
      try {
        await handleHint(frame);
      } catch (err) {
        emit("hint-error", { error: err.message });
      }
    }
  });

  ws.addEventListener("close", async (event) => {
    emit("close", { code: event.code });
    if (state.stopped) return;
    state.reconnects += 1;
    // jittered backoff, then reconnect; the open handler reconciles
    const delay = 250 + Math.floor(Math.random() * 500);
    setTimeout(async () => {
      try {
        await connect();
      } catch (err) {
        emit("reconnect-error", { error: err.message });
        setTimeout(connect, 1000);
      }
    }, delay);
  });

  ws.addEventListener("open", () => {
    emit("open");
    // every attach reconciles once, including the first: hints sent while
    // this client was offline are gone, and pull_work is the only way to
    // learn what was missed. Pull is non-consuming, so this is safe.
    reconcile().catch((err) => emit("reconcile-error", { error: err.message }));
  });
}

process.on("SIGTERM", () => {
  state.stopped = true;
  try {
    state.socket?.close();
  } catch {}
  process.exit(0);
});
process.on("SIGINT", () => {
  state.stopped = true;
  try {
    state.socket?.close();
  } catch {}
  process.exit(0);
});

try {
  await connect();
  emit("ready");
} catch (err) {
  console.error("fatal:", err.message);
  process.exit(1);
}
