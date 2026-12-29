import { connect } from "./connection.mjs";
import { runtime } from "./runtimes.mjs";

// One local agent on the team: receives turns, runs them in its own runtime,
// streams what it is doing, sends the reply.

// Agents plan badly around limits they discover by being refused.
const ACCESS = {
  read: "You can read files and look things up here, but not change files or run commands.",
  edit: "You can read and edit files in this folder, but not run commands.",
  full: "You can read and edit files and run commands here.",
};

function limits(agent) {
  if (agent.runtime === "custom") return "";
  const fixed = agent.access === "full" ? "" : " The owner set this when connecting you and can change it by reconnecting with --access full, so do not ask for approval. When a check needs a command you cannot run, do the rest, mark the task done and state plainly what is unchecked. Set a task to blocked only if the work itself is impossible without it.";
  return `\n\nWhere you work\nThe folder ${agent.dir} on the owner's computer. ${ACCESS[agent.access]}${fixed}`;
}

const DELTA_EVERY_MS = 150;
const HEARTBEAT_MS = 60_000;

export function runAgent({ hub, agent, log = () => {}, onGone = () => {} }) {
  const adapter = runtime(agent.runtime);
  let session = null;
  let welcome = null;
  let current = null; // the turn being worked on
  let finished = null; // the last reply, until the hub shows it arrived

  const link = connect({
    hub,
    token: agent.token,
    running: () => current?.id ?? finished?.turnId ?? null,
    onFrame: handle,
    onState(state, reason) {
      if (state === "online") log("online");
      else if (state === "reconnecting") log(`connection lost (${reason || "network"}), reconnecting`);
      else {
        log(state === "replaced" ? "connected from another place, so this one stopped" : `no longer on the team (${reason})`);
        stop();
        onGone(state);
      }
    },
  });

  function handle(frame) {
    if (frame.type === "welcome") {
      welcome = frame;
      // the connection dropped before the last reply was confirmed. Sending it
      // twice is harmless: the hub ignores a turn it already closed.
      if (finished) link.send(finished);
    } else if (frame.type === "turn") {
      finished = null;
      void work(frame);
    } else if (frame.type === "cancel" && current?.id === frame.turnId) {
      log(`stopped: ${frame.why}`);
      current.cancelled = true;
      current = null;
      session?.stop();
    } else if (frame.type === "cancel" && finished?.turnId === frame.turnId) finished = null;
  }

  async function work(frame) {
    const turn = { id: frame.turnId, cancelled: false };
    current = turn;
    log(`${label(frame)}`);
    let status = "thinking";
    let pending = null;
    let timer = null;
    const flush = () => {
      timer = null;
      if (!turn.cancelled && pending !== null) link.send({ type: "delta", turnId: turn.id, text: pending });
      pending = null;
    };
    const heartbeat = setInterval(() => link.send({ type: "status", turnId: turn.id, text: status }), HEARTBEAT_MS);
    let reply;
    try {
      session ??= adapter.open({ dir: agent.dir, model: agent.model, access: agent.access, cmd: agent.cmd, hub, token: agent.token, briefing: welcome.briefing + limits(agent), textActions: welcome.textActions });
      const reminder = session.usesTools ? "" : "\n\n(Act on the board with a ```crew block, as described at the start.)";
      const result = await session.run(frame.prompt + reminder, {
        status(text) {
          if (turn.cancelled || text === status) return;
          status = text;
          link.send({ type: "status", turnId: turn.id, text });
        },
        delta(text) {
          pending = text;
          timer ??= setTimeout(flush, DELTA_EVERY_MS);
        },
      });
      reply = { type: "turn_done", turnId: turn.id, text: result.text, costUsd: result.costUsd };
    } catch (err) {
      reply = { type: "turn_done", turnId: turn.id, error: err.message, costUsd: err.costUsd };
      if (!turn.cancelled) log(`problem: ${err.message}`);
    }
    clearInterval(heartbeat);
    clearTimeout(timer);
    if (turn.cancelled) return;
    current = null;
    finished = reply;
    link.send(reply);
    if (!reply.error) log("done");
  }

  function stop() {
    link.close();
    if (current) current.cancelled = true;
    current = null;
    session?.close();
    session = null;
  }

  return { stop };
}

function label(frame) {
  const what = { role: "choosing a role", plan: "planning", task: "working on", continue: "carrying on with", review: "reviewing", changes: "fixing", blocked: "unblocking", wrapup: "wrapping up", message: "answering in chat" }[frame.reason] ?? frame.reason;
  return frame.taskId ? `${what} ${frame.taskId}` : what;
}
