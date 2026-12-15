import { renderNudge } from "@agentglue/shared";
import type { WakeAdapter } from "@agentglue/shared";
import { jsonHeaders, permanent, postWake } from "./util.js";

// Kimi wake adapter: posts a user.message event to a hosted-agent session,
// which queues the nudge for the agent's next turn. Reference:
// platform.kimi.ai/docs/api-reference/sessions/send-events-to-a-session
//   POST https://api.moonshot.ai/v1/sessions/{session_id}/events
//   Authorization: Bearer <kimi api key>, kimi-api-version header required.
// The user creates the session once (console, CLI or API) with the agentglue
// MCP server declared on the agent, then pastes the session id here.
export const kimiAdapter: WakeAdapter = {
  kind: "kimi",

  async wake(agent, payload, _ctx) {
    const wake = agent.wake;
    if (wake.kind !== "kimi") return permanent(`agent wake kind is ${wake.kind}, not kimi`);
    if (!wake.apiKey) return permanent("missing kimi apiKey");
    if (!wake.sessionId) return permanent("missing kimi sessionId");

    const nudge = renderNudge(agent.name, payload);
    const body = {
      type: "next_turn",
      events: [{ type: "user.message", data: { content: [{ type: "text", text: nudge }] } }],
    };
    return postWake(`https://api.moonshot.ai/v1/sessions/${encodeURIComponent(wake.sessionId)}/events`, {
      headers: jsonHeaders({
        authorization: `Bearer ${wake.apiKey}`,
        "kimi-api-version": "2026-09-01-beta",
      }),
      body: JSON.stringify(body),
    });
  },
};
