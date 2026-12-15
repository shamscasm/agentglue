import { nowIso } from "@agentglue/shared";
import { CALLBACK_ENDPOINT_ERROR, EVENT_CATALOG, type EventStore } from "./model.js";
import { callbackUrlError, validSecretShape, verifyCallback } from "./deliver.js";

// The three MCP Events methods, dispatched from the MCP handler alongside
// tools. Everything is scoped to the authenticated agent: a bot can only
// subscribe to its own events, because the subscription rides its own token.

const REFRESH_WINDOW_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

export class SubscribeError extends Error {
  constructor(
    message: string,
    readonly code: number,
    readonly reason?: string,
  ) {
    super(message);
  }
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : 1));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}

async function deterministicSubscriptionId(agentId: string, url: string, name: string, args: unknown): Promise<string> {
  const material = `${agentId}|${url}|${name}|${canonicalJson(args ?? {})}`;
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(material));
  const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `sub_${hex.slice(0, 32)}`;
}

function validateArguments(eventName: string, args: unknown): Record<string, unknown> {
  const definition = EVENT_CATALOG.find((d) => d.name === eventName);
  if (!definition) throw new SubscribeError(`unknown event: ${eventName}`, -32602);
  if (args === undefined || args === null) return {};
  if (typeof args !== "object" || Array.isArray(args)) throw new SubscribeError("arguments must be an object", -32602);
  const allowed = new Set(Object.keys((definition.inputSchema as { properties?: Record<string, unknown> }).properties ?? {}));
  for (const key of Object.keys(args as Record<string, unknown>)) {
    if (!allowed.has(key)) throw new SubscribeError(`unknown argument for ${eventName}: ${key}`, -32602);
  }
  return args as Record<string, unknown>;
}

export function listEvents(): unknown {
  return { events: EVENT_CATALOG };
}

export async function subscribeEvent(
  store: EventStore,
  ctx: { agentId: string; workspaceId: string },
  params: Record<string, unknown>,
): Promise<unknown> {
  const name = params.name;
  if (typeof name !== "string") throw new SubscribeError("events/subscribe requires params.name", -32602);
  const args = validateArguments(name, params.arguments);

  const delivery = (params.delivery ?? {}) as Record<string, unknown>;
  if (delivery.mode !== "webhook") throw new SubscribeError("only webhook delivery is supported", -32602);
  const urlError = callbackUrlError(delivery.url);
  if (urlError) throw new SubscribeError(urlError, CALLBACK_ENDPOINT_ERROR, "invalid_url");
  if (!validSecretShape(delivery.secret)) {
    throw new SubscribeError("delivery.secret must be a whsec_ base64 key decoding to 24-64 bytes", -32602);
  }

  const url = delivery.url as string;
  const id = await deterministicSubscriptionId(ctx.agentId, url, name, args);
  const sub = {
    id,
    workspaceId: ctx.workspaceId,
    agentId: ctx.agentId,
    eventName: name,
    argumentsJson: canonicalJson(args),
    callbackUrl: url,
    secret: delivery.secret as string,
    refreshBefore: new Date(Date.now() + REFRESH_WINDOW_MS).toISOString(),
    createdAt: nowIso(),
  };

  // Idempotent creation: an existing row with the same identity means this is
  // a refresh. Skip the callback challenge when the URL and secret are
  // unchanged, so repeated subscribes do not hammer the receiver.
  const existing = await store.getSubscription(id);
  const unchanged = existing && existing.callbackUrl === url && existing.secret === sub.secret;
  if (!unchanged) {
    const verification = await verifyCallback(sub);
    if (!verification.ok) {
      const reason = verification.reason.includes("challenge") ? "challenge_failed" : verification.reason.includes("timeout") ? "timeout" : "verification_failed";
      throw new SubscribeError(`callback verification failed: ${verification.reason}`, CALLBACK_ENDPOINT_ERROR, reason);
    }
  }

  await store.upsertSubscription(sub);
  return { id, refreshBefore: sub.refreshBefore, cursor: null, truncated: false };
}

export async function unsubscribeEvent(
  store: EventStore,
  ctx: { agentId: string },
  params: Record<string, unknown>,
): Promise<unknown> {
  const name = params.name;
  if (typeof name !== "string") throw new SubscribeError("events/unsubscribe requires params.name", -32602);
  const delivery = (params.delivery ?? {}) as Record<string, unknown>;
  const url = typeof delivery.url === "string" ? delivery.url : "";
  const args = typeof params.arguments === "object" && params.arguments !== null ? params.arguments : {};
  const id = await deterministicSubscriptionId(ctx.agentId, url, name, args);
  await store.deleteSubscription(id);
  return {};
}
