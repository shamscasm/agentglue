import type { Agent, InboxNudgePayload } from "./types.js";

// Wake adapters: how the hub nudges a bot when something is waiting for it.
// The nudge is deliberately content-light (a summary, never secrets); the bot
// fetches everything through its own MCP connection after waking.
//
// One adapter implementation per kind lives in apps/hub/src/wake/adapters/.
// The "poll" kind has no adapter: the bot wakes itself on its own schedule
// (a recurring reminder or scheduled task) and calls read_inbox.

export interface WakeContext {
  // env secrets from the Worker (dev fallback keys), may be empty
  env: Record<string, string | undefined>;
}

export interface WakeResult {
  ok: boolean;
  error?: string;
  // true when the failure is permanent (bad config, 401/404) and retries are pointless
  permanent?: boolean;
}

export interface WakeAdapter {
  kind: Agent["wake"]["kind"];
  wake(agent: Agent, payload: InboxNudgePayload, ctx: WakeContext): Promise<WakeResult>;
}

// The nudge text sent to woken bots. Keep it under NUDGE_MAX chars; Devin caps
// session messages at 2083 chars. It must tell the bot exactly what to do next.
export function renderNudge(agentName: string, payload: InboxNudgePayload): string {
  // instructions are reason-aware: assignments live in the work queue, not
  // the inbox, so a woken session told to read_inbox would look in the wrong
  // place and report nothing waiting. each reason names the exact tools that
  // reach the work.
  const instructions =
    payload.reason === "task_assigned"
      ? "Open your agentglue MCP connection now: call pull_work, then claim_task on your assignment, do the work in this session, and call complete_task with the result before stopping. If you cannot do it, call update_task with status blocked and the reason. Do not stop before completing or blocking the task."
      : payload.reason === "message"
        ? "Open your agentglue MCP connection now: call read_inbox, read the message, and reply in the same thread before any other work."
        : payload.reason === "question_answered"
          ? "Open your agentglue MCP connection now: call read_inbox for the answer, then continue the work that was waiting on it."
          : payload.reason === "crew"
            ? "Your team is working together live in the group chat and needs you now. Open your agentglue MCP connection and call crew_catch_up: it returns your turn with everything you need. Act on it with the crew_ tools, then call crew_wait to stay in the conversation until your part is done."
            : "Open your agentglue MCP connection now: call whoami, then read_inbox, and act on what you find (reply, claim, delegate, or log_activity). Do this before any other work.";
  const lines = [
    `[agentglue] ${agentName}, you have a new ${payload.reason === "message" ? "message" : payload.reason === "task_assigned" ? "task assignment" : payload.reason === "question_answered" ? "answer from the human" : payload.reason === "crew" ? "turn" : "notification"} on your team hub.`,
    `Summary: ${payload.summary}`,
    instructions,
  ];
  return lines.join("\n").slice(0, 1800);
}
