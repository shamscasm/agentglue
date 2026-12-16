// Bridge client: holds the agent socket, executes assigned work through the
// honest runtime picker, and reconciles once after every reconnect. Mirrors
// the reference push client contract: zero polling while idle, claim before
// work, complete with evidence, never reply in chat.

// Node 22+ exposes a global WebSocket client
import { pickRuntime } from "./runtimes.mjs";

function log(...args) {
  if (process.env.BRIDGE_DEBUG) console.error("[bridge]", ...args);
}

export class BridgeClient {
  constructor(config, identity) {
    this.config = config;
    this.identity = identity;
    this.socket = null;
    this.stopped = false;
    this.processing = false;
    this.pending = false;
  }

  async rpc(method, params, id = 1) {
    const res = await fetch(`${this.config.hubUrl}/mcp/${this.config.token}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
    });
    return res.json();
  }

  async callTool(name, args) {
    const body = await this.rpc("tools/call", { name, arguments: args });
    if (body.result?.isError) throw new Error(`tool error in ${name}: ${body.result.content[0].text}`);
    return JSON.parse(body.result.content[0].text);
  }

  async ticket() {
    const res = await fetch(`${this.config.hubUrl}/api/v2/agent/socket-ticket`, {
      method: "POST",
      headers: { authorization: `Bearer ${this.config.token}`, "content-type": "application/json" },
      body: "{}",
    });
    if (!res.ok) throw new Error(`ticket failed: ${res.status}`);
    return (await res.json()).ticket;
  }

  async connect() {
    const ticket = await this.ticket();
    const wsUrl = new URL(`/agent/v1?ticket=${encodeURIComponent(ticket)}`, this.config.hubUrl);
    wsUrl.protocol = wsUrl.protocol === "https:" ? "wss:" : "ws:";
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(wsUrl.toString());
      ws.onopen = () => {
        log("socket open");
        this.socket = ws;
        resolve();
      };
      ws.onerror = (err) => { log("ws error", err.message ?? err); reject(err); };
      ws.onclose = () => {
        this.socket = null;
        if (!this.stopped) {
          const delay = Math.min(15000, 1000 * Math.pow(2, Math.random()));
          setTimeout(() => void this.connect().then(() => this.reconcile()).catch(() => {}), delay);
        }
      };
      ws.onmessage = (event) => {
        if (this.socket === ws && !this.stopped) {
          void this.handleFrame(event.data).catch(() => log("frame handling failed"));
        }
      };
    });
  }

  async handleFrame(data) {
    let frame;
    try {
      frame = JSON.parse(typeof data === "string" ? data : data.toString());
    } catch {
      return;
    }
    // A transport test must work even during a long task. Never log the
    // challenge or send it to a model, the work queue or a runtime.
    if (this.stopped) return;
    if (frame?.type === "delivery.test") {
      if (frame.v !== 1 || typeof frame.testId !== "string" || !frame.testId ||
          typeof frame.challenge !== "string" || !/^agc-[0-9a-f]{24}$/.test(frame.challenge)) return;
      const socket = this.socket;
      // The socket can deliver faster than the hub records the push. Only
      // retry that transient state. Never retry rejections or poll for work.
      for (const delay of [0, 100, 300, 900, 1800]) {
        if (delay) await new Promise(resolve => setTimeout(resolve, delay));
        if (this.stopped || socket !== this.socket) return;
        try {
          const receipt = await this.callTool("acknowledge_delivery", { challenge: frame.challenge });
          log(receipt?.verified ? "delivery test acknowledged" : "delivery test not verified");
          return;
        } catch (err) {
          if (!err.message?.includes("challenge was never delivered (state: created)")) throw err;
        }
      }
      log("delivery test pending beyond retry limit");
      return;
    }
    if (frame?.event === "work.available" || frame?.type === "work.available") {
      if (this.processing) {
        this.pending = true;
        return;
      }
      await this.drain();
    }
  }

  async reconcile() {
    await this.drain();
  }

  async drain() {
    if (this.processing) return;
    this.processing = true;
    try {
      for (;;) {
        this.pending = false;
        const pulled = await this.callTool("pull_work", {});
      log("pulled", JSON.stringify(pulled).slice(0, 150));
        const items = (pulled.items ?? []).filter((item) => item.kind === "task.assigned");
        for (const item of items) {
          await this.executeOne(item).catch((err) => log("exec error", err.message));
        }
        if (!this.pending) break;
      }
    } finally {
      this.processing = false;
    }
  }

  async executeOne(item) {
    const taskId = item.task_id ?? item.taskId ?? item.refId ?? item.payload?.taskId;
    if (!taskId) return;
    // claim before work: another receiver may be racing for the same task
    const claim = await this.callTool("claim_task", { taskId }).catch((err) => { log("claim error", err.message); return null; });
    if (!claim) return;
    log("claimed", taskId);
    const task = claim.task ?? { id: taskId, title: item.title ?? "untitled" };
    const runtime = pickRuntime({ title: task.title, input: parseInput(task.brief) });
    const outcome = await runtime.execute({ title: task.title, input: parseInput(task.brief) });
    log("outcome", JSON.stringify(outcome).slice(0, 120));
    if (outcome.ok) {
      await this.callTool("complete_task", { taskId, result: outcome.result }).catch((err) => log("complete error", err.message));
    } else {
      await this.callTool("update_task", { taskId, status: "blocked", note: `bridge runtime ${runtime.id}: ${outcome.reason}` }).catch(() => {});
    }
  }

  async run() {
    await this.connect();
    // first connect reconciles anything missed while the process was offline
    await this.reconcile();
  }

  stop() {
    this.stopped = true;
    this.socket?.close?.();
  }
}

function parseInput(brief) {
  if (typeof brief !== "string") return {};
  try {
    const parsed = JSON.parse(brief);
    return typeof parsed === "object" && parsed !== null ? parsed : {};
  } catch {
    return {};
  }
}
