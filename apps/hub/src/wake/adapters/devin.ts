import { renderNudge } from "@stickyagents/shared";
import type { WakeAdapter } from "@stickyagents/shared";
import { jsonHeaders, permanent, postWake } from "./util.js";

// Devin wake adapter. Research facts (CONTRACT.md):
//   POST https://api.devin.ai/v3/organizations/{org_id}/sessions creates a session
//   POST https://api.devin.ai/v3/organizations/{org_id}/sessions/{session_id}/messages messages one
//   Auth: Authorization: Bearer cog_...
// When the wake config carries a sessionId the nudge goes into that running
// session ({"message": ...}); otherwise a fresh session is created with the
// nudge as its prompt ({"prompt": ...}). The org id is required; missing
// config is a permanent failure. The api key may fall back to the worker
// secret DEVIN_API_KEY.
export const devinAdapter: WakeAdapter = {
  kind: "devin",

  async wake(agent, payload, ctx) {
    const wake = agent.wake;
    if (wake.kind !== "devin") return permanent(`agent wake kind is ${wake.kind}, not devin`);
    const apiKey = wake.apiKey || ctx.env.DEVIN_API_KEY;
    if (!apiKey) return permanent("missing devin apiKey (set it on the agent or as the DEVIN_API_KEY worker secret)");
    if (!wake.orgId) return permanent("missing devin orgId");

    const nudge = renderNudge(agent.name, payload);
    const org = encodeURIComponent(wake.orgId);
    let url: string;
    let body: string;
    if (wake.sessionId) {
      url = `https://api.devin.ai/v3/organizations/${org}/sessions/${encodeURIComponent(wake.sessionId)}/messages`;
      body = JSON.stringify({ message: nudge });
    } else {
      url = `https://api.devin.ai/v3/organizations/${org}/sessions`;
      body = JSON.stringify({ prompt: nudge });
    }
    return postWake(url, {
      headers: jsonHeaders({ authorization: `Bearer ${apiKey}` }),
      body,
    });
  },
};
