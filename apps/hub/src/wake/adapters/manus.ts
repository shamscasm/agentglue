import { renderNudge } from "@stickyagents/shared";
import type { WakeAdapter } from "@stickyagents/shared";
import { jsonHeaders, permanent, postWake } from "./util.js";

// Manus wake adapter. Research facts (CONTRACT.md):
//   POST https://api.manus.ai/v2/task.sendMessage (or task.create when no taskId)
//   Auth header: x-manus-api-key: <key>
//   Use task_id when configured, agent-default-main_task as the persistent
//   default agent id.
//
// Interpretation note: the two clauses conflict when no taskId is configured
// (task.create takes no task id, so agent-default-main_task could never be
// used). We honor the "persistent default agent id" clause: nudges always go
// to task.sendMessage, with task_id falling back to agent-default-main_task,
// the Manus shortcut for the IM agent's main task. That keeps one continuous
// conversation instead of spawning an orphan task per nudge.
export const MANUS_DEFAULT_TASK_ID = "agent-default-main_task";

export const manusAdapter: WakeAdapter = {
  kind: "manus",

  async wake(agent, payload, _ctx) {
    const wake = agent.wake;
    if (wake.kind !== "manus") return permanent(`agent wake kind is ${wake.kind}, not manus`);
    if (!wake.apiKey) return permanent("missing manus apiKey");

    const nudge = renderNudge(agent.name, payload);
    const body = {
      task_id: wake.taskId ?? MANUS_DEFAULT_TASK_ID,
      message: { content: nudge },
    };
    return postWake("https://api.manus.ai/v2/task.sendMessage", {
      headers: jsonHeaders({ "x-manus-api-key": wake.apiKey }),
      body: JSON.stringify(body),
    });
  },
};
