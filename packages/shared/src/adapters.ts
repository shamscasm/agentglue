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
  const lines = [
    `[stickyagents] ${agentName}, you have a new ${payload.reason === "message" ? "message" : payload.reason === "task_assigned" ? "task assignment" : payload.reason === "question_answered" ? "answer from the human" : "notification"} on your team hub.`,
    `Summary: ${payload.summary}`,
    `Open your stickyagents MCP connection now: call whoami, then read_inbox, and act on what you find (reply, claim, delegate, or log_activity). Do this before any other work.`,
  ];
  return lines.join("\n").slice(0, 1800);
}
