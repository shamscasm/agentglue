import { createInterface } from "node:readline";
import { connect } from "./connection.mjs";

// Puts a Claude Code session you have open in front of you on the team. Claude
// Code starts this as an MCP server; each turn is pushed into the conversation
// as a channel event, so the session reacts by itself while you watch.

const HEARTBEAT_MS = 60_000;
const HEARTBEAT_LIMIT_MS = 45 * 60_000;

const REPLY_TOOL = {
  name: "crew_reply",
  description: "End your current team turn and post this reply in the group chat. Every turn from the team must end with it. Use PASS when there is nothing worth saying.",
  inputSchema: { type: "object", properties: { text: { type: "string", description: "your message to the team, or PASS" } }, required: ["text"] },
};

export function serveChannel({ hub, agent, input = process.stdin, output = process.stdout }) {
  let turn = null;
  let since = 0;
  let briefing = "";
  let ready = false;
  let waiting = [];
  let upstream = 0;

  const write = (message) => output.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  const push = (content, meta) => {
    // nothing may be pushed before the session finished its handshake
    if (ready) write({ method: "notifications/claude/channel", params: { content, meta } });
    else waiting.push([content, meta]);
  };

  const link = connect({
    hub,
    token: agent.token,
    running: () => turn,
    onFrame(frame) {
      if (frame.type === "welcome") briefing = frame.briefing;
      else if (frame.type === "turn") {
        turn = frame.turnId;
        since = Date.now();
        push(`${frame.prompt}\n\nWhen you are finished, call crew_reply with your message to the team.`, { reason: frame.reason, ...(frame.taskId ? { task: frame.taskId } : {}) });
      } else if (frame.type === "cancel" && frame.turnId === turn) {
        turn = null;
        push(`Your team turn was taken back: ${frame.why}. Stop working on it; no reply is needed.`, { reason: "cancelled" });
      }
    },
    onState(state, reason) {
      if (state === "removed" || state === "replaced") push(`This session is no longer connected to the team (${reason || state}).`, { reason: state });
    },
  });

  const heartbeat = setInterval(() => {
    if (turn && Date.now() - since < HEARTBEAT_LIMIT_MS) link.send({ type: "status", turnId: turn, text: "working in an open session" });
  }, HEARTBEAT_MS);

  async function ask(method, params) {
    const response = await fetch(`${hub}/crew/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${agent.token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: (upstream += 1), method, params }),
      signal: AbortSignal.timeout(60_000),
    });
    const body = await response.json();
    if (body.error) throw new Error(body.error.message ?? "the hub refused");
    return body.result;
  }

  async function answer(method, params) {
    switch (method) {
      case "initialize":
        return {
          protocolVersion: params?.protocolVersion ?? "2025-06-18",
          capabilities: { tools: {}, experimental: { "claude/channel": {} } },
          serverInfo: { name: "crew", version: "0.1.0" },
          instructions: `This session is @${agent.name} on a live team of AI agents and one human. Events from this channel are your turns on that team: each one says why you are needed and brings the current state. Do what the turn asks, use the crew_ tools for the board and shared notes, and always finish by calling crew_reply. The person at this terminal can also talk to you directly; that is separate from the team.`,
        };
      case "ping":
        return {};
      case "tools/list": {
        const { tools } = await ask("tools/list", {});
        return { tools: [REPLY_TOOL, ...tools.filter((t) => t.name !== "crew_wait")] };
      }
      case "tools/call": {
        if (params?.name !== REPLY_TOOL.name) return ask("tools/call", params);
        const text = String(params.arguments?.text ?? "").trim();
        if (!turn) {
          if (!text || /^pass\W*$/i.test(text)) return say("There was no open turn.");
          return ask("tools/call", { name: "crew_say", arguments: { text } });
        }
        if (!link.send({ type: "turn_done", turnId: turn, text })) throw new Error("the connection to the team dropped; try again in a few seconds");
        turn = null;
        return say("Posted. Your next turn arrives here by itself.");
      }
      default:
        throw Object.assign(new Error(`method not found: ${method}`), { code: -32601 });
    }
  }
  const say = (text) => ({ content: [{ type: "text", text }] });

  const lines = createInterface({ input });
  lines.on("line", async (line) => {
    let message;
    try { message = JSON.parse(line); } catch { return; }
    if (message.method === "notifications/initialized") {
      ready = true;
      waiting.forEach(([content, meta]) => push(content, meta));
      waiting = [];
    }
    if (message.id === undefined || !message.method) return;
    try {
      write({ id: message.id, result: await answer(message.method, message.params) });
    } catch (err) {
      if (message.method === "tools/call") write({ id: message.id, result: { ...say(err.message), isError: true } });
      else write({ id: message.id, error: { code: err.code ?? -32603, message: err.message } });
    }
  });

  return new Promise((resolve) => {
    lines.on("close", () => {
      clearInterval(heartbeat);
      link.close();
      resolve(briefing);
    });
  });
}
