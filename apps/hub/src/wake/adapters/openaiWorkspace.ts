import { renderNudge } from "@stickyagents/shared";
import type { WakeAdapter } from "@stickyagents/shared";
import { jsonHeaders, permanent, postWake } from "./util.js";

// ChatGPT workspace agent wake adapter. Research facts (CONTRACT.md):
//   POST https://api.chatgpt.com/v1/workspace_agents/{agent_id}/trigger
//   Auth: Authorization: Bearer <agent access token>
//   Body: {"input": "...", "conversation_key": "..."}
// conversation_key is only sent when configured; without it each trigger is a
// fresh run, with it the agent continues one persistent conversation.
export const openaiWorkspaceAdapter: WakeAdapter = {
  kind: "openai_workspace",

  async wake(agent, payload, _ctx) {
    const wake = agent.wake;
    if (wake.kind !== "openai_workspace") return permanent(`agent wake kind is ${wake.kind}, not openai_workspace`);
    if (!wake.accessToken) return permanent("missing openai_workspace accessToken");
    if (!wake.agentId) return permanent("missing openai_workspace agentId");

    const nudge = renderNudge(agent.name, payload);
    const url = `https://api.chatgpt.com/v1/workspace_agents/${encodeURIComponent(wake.agentId)}/trigger`;
    const body: Record<string, string> = { input: nudge };
    if (wake.conversationKey) body.conversation_key = wake.conversationKey;
    return postWake(url, {
      headers: jsonHeaders({ authorization: `Bearer ${wake.accessToken}` }),
      body: JSON.stringify(body),
    });
  },
};
