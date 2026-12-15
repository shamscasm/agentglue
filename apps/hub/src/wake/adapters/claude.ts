import { renderNudge } from "@agentglue/shared";
import type { WakeAdapter } from "@agentglue/shared";
import { jsonHeaders, permanent, postWake } from "./util.js";

// Claude wake adapter: fires a Claude Code routine through its API trigger.
// Reference: platform.claude.com/docs/en/api/claude-code/routines-fire
//   POST https://api.anthropic.com/v1/claude_code/routines/{routine_id}/fire
//   Authorization: Bearer <per-routine token, sk-ant-oat01-...>
//   anthropic-version header is required; any version from 2023-06-01 works.
//
// The token is scoped to one routine and grants nothing but fires, which makes
// it the safest credential in the hub. Note the platform's own limits: 30
// fires per routine per hour, 100 per account per hour. agentglue's wake
// coalescing (one pending nudge per bot) is what keeps teams inside those.
export const claudeAdapter: WakeAdapter = {
  kind: "claude",

  async wake(agent, payload, _ctx) {
    const wake = agent.wake;
    if (wake.kind !== "claude") return permanent(`agent wake kind is ${wake.kind}, not claude`);
    if (!wake.token) return permanent("missing claude routine token");
    if (!wake.routineId) return permanent("missing claude routine id");

    const nudge = renderNudge(agent.name, payload);
    return postWake(`https://api.anthropic.com/v1/claude_code/routines/${encodeURIComponent(wake.routineId)}/fire`, {
      headers: jsonHeaders({
        authorization: `Bearer ${wake.token}`,
        "anthropic-version": "2026-10-21",
      }),
      body: JSON.stringify({ text: nudge }),
    });
  },
};
