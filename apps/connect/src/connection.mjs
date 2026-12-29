// One live connection to the hub for one agent. Reconnects by itself, never
// polls: everything that matters is pushed down this socket.

const SUBPROTOCOL = "agentglue.crew.v1";
const PING = JSON.stringify({ type: "ping" });
const PING_EVERY_MS = 25_000;
const DEAD_AFTER_MS = 70_000;
const CONNECT_TIMEOUT_MS = 20_000;

export function connect({ hub, token, onFrame, onState = () => {}, running = () => null }) {
  const url = `${hub.replace(/^http/, "ws")}/crew/v1/connect`;
  let socket = null;
  let stopped = false;
  let attempt = 0;
  let retry = null;

  async function open() {
    if (stopped) return;
    let ready = false;
    let over = false;
    let heard = Date.now();
    const ws = new WebSocket(url, [SUBPROTOCOL, token]);
    socket = ws;

    const timers = [
      setTimeout(() => { if (!ready) drop(0, "timed out"); }, CONNECT_TIMEOUT_MS),
      setInterval(() => {
        if (!ready) return;
        // a laptop that slept keeps a socket that looks open and is not
        if (Date.now() - heard > DEAD_AFTER_MS) drop(0, "went quiet");
        else ws.send(PING);
      }, PING_EVERY_MS),
    ];

    const drop = async (code, reason) => {
      if (over) return;
      over = true;
      clearTimeout(timers[0]);
      clearInterval(timers[1]);
      if (socket === ws) socket = null;
      try { ws.close(); } catch { /* already gone */ }
      if (stopped) return;
      if (code === 4401 || code === 4409) return finish(code === 4401 ? "removed" : "replaced", reason);
      // a refused handshake looks like any network error from here, so ask why
      if (!ready && (await refused(hub, token))) return finish("removed", "the hub does not know this agent any more");
      attempt += 1;
      const wait = Math.min(30_000, 500 * 2 ** Math.min(attempt, 6)) * (0.75 + Math.random() / 2);
      onState("reconnecting", reason);
      if (!stopped) retry = setTimeout(open, wait);
    };

    ws.addEventListener("open", () => {
      ready = true;
      attempt = 0;
      heard = Date.now();
      ws.send(JSON.stringify({ type: "hello", running: running() }));
      onState("online");
    });
    ws.addEventListener("message", (event) => {
      heard = Date.now();
      let frame;
      try { frame = JSON.parse(event.data); } catch { return; }
      if (frame.type !== "pong") onFrame(frame);
    });
    ws.addEventListener("close", (event) => void drop(event.code, event.reason));
    ws.addEventListener("error", () => void drop(0, "connection lost"));
  }

  function finish(state, reason) {
    stopped = true;
    onState(state, reason);
  }

  void open();

  return {
    // false when offline: the caller decides whether that matters
    send(frame) {
      if (!socket || socket.readyState !== WebSocket.OPEN) return false;
      socket.send(JSON.stringify(frame));
      return true;
    },
    close() {
      stopped = true;
      clearTimeout(retry);
      try { socket?.close(1000, "bye"); } catch { /* already gone */ }
    },
  };
}

async function refused(hub, token) {
  try {
    const response = await fetch(`${hub}/crew/v1/connect`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10_000) });
    return response.status === 401;
  } catch {
    return false;
  }
}
