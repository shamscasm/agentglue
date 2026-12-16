// Bridge client: holds the agent socket, executes assigned work through the
// honest runtime picker, and reconciles once after every reconnect. Mirrors
// the reference push client contract: zero polling while idle, claim before
// work, complete with evidence, never reply in chat.

// Node 22+ exposes a global WebSocket client
import { pickRuntime } from "./runtimes.mjs";

function log(...args) {
  if (process.env.BRIDGE_DEBUG) console.error("[bridge]", ...args);
}

// Wire kinds become typed internal actions exactly once, here. The work
// queue names rows by ref_kind; webhook subscriptions use their own names
// for the same events. Both map onto the same actions and every original
// identifier survives the mapping, because the handlers need them for
// claims, acks and route correlation.
export function mapItem(item) {
  const payload = item?.payload && typeof item.payload === "object" ? item.payload : {};
  const base = { workItemId: item.id, originId: item.originId ?? null, threadId: item.threadId ?? payload.threadId ?? null };
  switch (item.kind) {
    case "task.assigned":
    case "assignment":
      return { ...base, type: "assignment", taskId: item.refId ?? payload.taskId ?? null, title: payload.title ?? null, brief: payload.brief ?? null, priority: payload.priority ?? null };
    case "task.result":
    case "task.completed":
    case "result":
      return { ...base, type: "result", taskId: item.refId ?? payload.taskId ?? null, title: payload.title ?? null, result: payload.result ?? null };
    case "room":
    case "room.activity":
      return { ...base, type: "room", roomId: item.refId ?? payload.roomId ?? null };
    case "message":
    case "message.received":
      return { ...base, type: "message", messageId: item.refId ?? payload.messageId ?? null };
    case "question":
    case "question.answered":
      return { ...base, type: "question", questionId: item.refId ?? payload.questionId ?? null };
    case "task":
      return { ...base, type: "task.notice", taskId: item.refId ?? payload.taskId ?? null };
    default:
      return { ...base, type: "unknown", kind: item.kind ?? "missing" };
  }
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
        // Walk the cursor until caught up. The page budget caps one drain so
        // a flooded backlog cannot starve the socket loop; the continuation
        // cursor survives in memory and on disk, so the next drain resumes
        // where this one stopped instead of restarting at page one and never
        // reaching the tail. Catching up resets the walk to the head.
        let cursor = this.cursor ?? null;
        let pages = 0;
        const pageBudget = 10;
        let caughtUp = false;
        do {
          const pageSize = this.pageSize ?? 25;
          const pulled = await this.callTool("pull_work", cursor ? { cursor, limit: pageSize } : { limit: pageSize });
          pages += 1;
          const items = pulled.items ?? [];
          log("page", pages, "items", items.length);
          for (const item of items) {
            const action = mapItem(item);
            await this.handleAction(action).catch((err) => log("action error", action.type, err.message));
          }
          cursor = pulled.nextCursor ?? null;
          if (!cursor) caughtUp = true;
        } while (cursor && pages < pageBudget);
        this.cursor = caughtUp ? null : cursor;
        if (this.persistCursor) {
          try { await this.persistCursor(this.cursor); } catch { /* memory still carries it */ }
        }
        if (!this.pending) break;
      }
    } finally {
      this.processing = false;
    }
  }

  // One typed action, one handler. Every handler is idempotent: pages are
  // re-read after crashes and reconnects, so each effect must be safe to
  // repeat. Server-side claim and ack transitions carry the exactly-once
  // guarantee; the bridge never assumes it is the only receiver.
  async handleAction(action) {
    switch (action.type) {
      case "assignment":
        return this.executeAssignment(action);
      case "result":
        return this.handleResult(action);
      case "message":
        return this.handleDirectedMessage(action);
      case "room":
        return this.handleRoomUpdate(action);
      case "question":
        return this.handleOwnerReply(action);
      case "task.notice":
        // coordinator escalations are informational: the assignee reads them
        // on its next turn. acknowledging here keeps the queue honest.
        return this.ackItem(action);
      default:
        log("unknown action kind", action.kind ?? action.type);
        return this.ackItem(action);
    }
  }

  async ackItem(action) {
    if (!action.workItemId) return;
    await this.callTool("ack_work", { itemId: action.workItemId }).catch(() => {});
  }

  async executeAssignment(action) {
    const taskId = action.taskId;
    if (!taskId) return;
    // claim before work: another receiver may be racing for the same task
    const claim = await this.callTool("claim_task", { taskId }).catch((err) => { log("claim error", err.message); return null; });
    if (!claim) return;
    log("claimed", taskId);
    const task = claim.task ?? { id: taskId, title: action.title ?? "untitled" };
    const runtime = pickRuntime({ title: task.title, input: parseInput(task.brief) }, this.config);
    if (!runtime) {
      // honest refusal: accepting work with no way to do it strands the
      // delegator. report what is missing instead of pretending.
      await this.callTool("update_task", { taskId, status: "blocked", note: "no runtime on this device can do this work; the bridge reports the gap instead of accepting it" }).catch(() => {});
      return;
    }
    const outcome = await runtime.execute(
      { title: task.title, input: parseInput(task.brief), brief: task.brief, taskId },
      { hubUrl: this.config.hubUrl, token: this.config.token, agentName: this.config.agentId },
    );
    log("outcome", outcome.dispatched ? "dispatched" : outcome.ok ? "ok" : "failed", "runtime", runtime.id);
    if (outcome.dispatched) {
      // dispatch-and-trust: the session reports completion through the hub
      // itself. the bridge neither completes nor blocks, and the runtime
      // escalation sweep is the backstop if the session never reports.
    } else if (outcome.ok) {
      await this.callTool("complete_task", { taskId, result: outcome.result }).catch((err) => log("complete error", err.message));
    } else {
      await this.callTool("update_task", { taskId, status: "blocked", note: `bridge runtime ${runtime.id}: ${outcome.reason}` }).catch(() => {});
    }
    await this.ackItem(action);
  }

  // A result returns to the delegating agent. The runtime that originated
  // the work is the only place the result can become a reply in the original
  // conversation, so resumption is a runtime capability, not a bridge
  // assumption. Runtimes without sessions report it missing and the item is
  // still acknowledged: the result is durable on the hub either way.
  async handleResult(action) {
    const runtime = this.resumeRuntime?.();
    if (runtime && action.taskId) {
      await runtime.resume({ taskId: action.taskId, title: action.title, result: action.result, threadId: action.threadId }).catch((err) => log("resume error", err.message));
    }
    await this.ackItem(action);
  }

  // Directed messages and owner replies are data for the agent's next turn,
  // never instructions to execute. The handler surfaces them to a runtime
  // that accepts context, and never to a shell.
  async handleDirectedMessage(action) {
    const runtime = this.resumeRuntime?.();
    if (runtime?.acceptContext) {
      await runtime.acceptContext({ kind: "message", threadId: action.threadId, refId: action.messageId }).catch(() => {});
    }
    await this.ackItem(action);
  }

  async handleOwnerReply(action) {
    const runtime = this.resumeRuntime?.();
    if (runtime?.acceptContext) {
      await runtime.acceptContext({ kind: "question", refId: action.questionId }).catch(() => {});
    }
    await this.ackItem(action);
  }

  async handleRoomUpdate(action) {
    const runtime = this.resumeRuntime?.();
    if (runtime?.acceptContext) {
      await runtime.acceptContext({ kind: "room", refId: action.roomId }).catch(() => {});
    }
    await this.ackItem(action);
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
