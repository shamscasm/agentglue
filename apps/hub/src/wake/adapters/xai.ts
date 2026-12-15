import { renderNudge } from "@stickyagents/shared";
import type { WakeAdapter } from "@stickyagents/shared";
import { jsonHeaders, permanent, postWake } from "./util.js";

// xAI (Grok) wake adapter. Research facts (CONTRACT.md):
//   POST https://api.x.ai/v1/responses
//   Authorization: Bearer <key>
//   standard OpenAI-responses-style body with the nudge as input.
// The model defaults to grok-4 when the wake config does not pin one.
export const DEFAULT_XAI_MODEL = "grok-4";

export const xaiAdapter: WakeAdapter = {
  kind: "xai",

  async wake(agent, payload, _ctx) {
    const wake = agent.wake;
    if (wake.kind !== "xai") return permanent(`agent wake kind is ${wake.kind}, not xai`);
    if (!wake.apiKey) return permanent("missing xai apiKey");

    const nudge = renderNudge(agent.name, payload);
    const body = {
      model: wake.model ?? DEFAULT_XAI_MODEL,
      input: nudge,
    };
    return postWake("https://api.x.ai/v1/responses", {
      headers: jsonHeaders({ authorization: `Bearer ${wake.apiKey}` }),
      body: JSON.stringify(body),
    });
  },
};
