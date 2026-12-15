import { renderNudge } from "@stickyagents/shared";
import type { WakeAdapter } from "@stickyagents/shared";
import { permanent, postWake } from "./util.js";

// Mouse wake adapter. Research facts (CONTRACT.md):
//   POST <webhookUrl> with Authorization: Bearer <token>;
//   the body becomes the agent's next requirement.
// The body is the rendered nudge as plain text, so the whole payload lands in
// the agent's briefing verbatim.
export const mouseAdapter: WakeAdapter = {
  kind: "mouse",

  async wake(agent, payload, _ctx) {
    const wake = agent.wake;
    if (wake.kind !== "mouse") return permanent(`agent wake kind is ${wake.kind}, not mouse`);
    if (!wake.webhookUrl) return permanent("missing mouse webhookUrl");
    if (!wake.token) return permanent("missing mouse token");

    const nudge = renderNudge(agent.name, payload);
    return postWake(wake.webhookUrl, {
      headers: {
        authorization: `Bearer ${wake.token}`,
        "content-type": "text/plain; charset=utf-8",
      },
      body: nudge,
    });
  },
};
