import { renderNudge } from "@stickyagents/shared";
import type { WakeAdapter } from "@stickyagents/shared";
import { hmacSha256Hex, permanent, postWake } from "./util.js";

// Generic webhook wake adapter. Research facts (CONTRACT.md):
//   POST the nudge payload JSON to the configured URL with header
//   x-stickyagents-signature: sha256=<hmac>, the HMAC key being the row's
//   signingSecret, plus any user headers.
// The HMAC is computed over the exact raw body bytes so receivers can verify
// it before parsing. User-supplied headers are applied first; content-type
// and the signature always win so the contract cannot be broken by config.
// The worker secret WEBHOOK_SIGNING_SECRET is the fallback key when the row
// has none.
export const webhookAdapter: WakeAdapter = {
  kind: "webhook",

  async wake(agent, payload, ctx) {
    const wake = agent.wake;
    if (wake.kind !== "webhook") return permanent(`agent wake kind is ${wake.kind}, not webhook`);
    if (!wake.url) return permanent("missing webhook url");
    const secret = wake.signingSecret || ctx.env.WEBHOOK_SIGNING_SECRET;
    if (!secret) return permanent("missing webhook signingSecret (set it on the agent or as the WEBHOOK_SIGNING_SECRET worker secret)");

    const nudge = renderNudge(agent.name, payload);
    const body = JSON.stringify({
      type: "inbox_nudge",
      agent: { id: agent.id, name: agent.name },
      nudge,
      payload,
    });
    const signature = await hmacSha256Hex(secret, body);
    // user headers apply first, except anything colliding with the signing
    // contract (header names are case-insensitive, so filter case-insensitively)
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(wake.headers ?? {})) {
      const lower = name.toLowerCase();
      if (lower === "content-type" || lower === "x-stickyagents-signature") continue;
      headers[name] = value;
    }
    headers["content-type"] = "application/json";
    headers["x-stickyagents-signature"] = `sha256=${signature}`;
    return postWake(wake.url, { headers, body });
  },
};
