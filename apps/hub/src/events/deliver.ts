import { newId, nowIso } from "@agentglue/shared";
import type { EventDelivery, EventStore, EventSubscription } from "./model.js";

// Verification, signing and delivery for MCP Events webhook callbacks.
//
// Signatures follow Standard Webhooks: the key is the base64-decoded bytes of
// the subscription secret (the part after whsec_), the signed content is
// `${webhook-id}.${webhook-timestamp}.${body}` exactly as sent, and the
// signature header carries `v1,<base64-hmac-sha256>`.

export const DELIVERY_RETRY_DELAYS_MS = [30_000, 2 * 60_000, 10 * 60_000, 60 * 60_000];
export const DELIVERY_MAX_ATTEMPTS = 5;

function base64ToBytes(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function bytesToBase64(bytes: ArrayBuffer | Uint8Array): string {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let binary = "";
  for (let i = 0; i < view.length; i++) binary += String.fromCharCode(view[i]!);
  return btoa(binary);
}

export function secretBytes(secret: string): Uint8Array {
  const encoded = secret.startsWith("whsec_") ? secret.slice("whsec_".length) : secret;
  return base64ToBytes(encoded);
}

export function validSecretShape(secret: unknown): secret is string {
  if (typeof secret !== "string" || !secret.startsWith("whsec_")) return false;
  try {
    const bytes = secretBytes(secret);
    return bytes.length >= 24 && bytes.length <= 64;
  } catch {
    return false;
  }
}

async function hmacSha256(keyBytes: Uint8Array, content: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", keyBytes as unknown as ArrayBuffer, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(content));
  return bytesToBase64(signature);
}

export async function signRequest(secret: string, webhookId: string, timestampSeconds: number, body: string): Promise<string> {
  const content = `${webhookId}.${timestampSeconds}.${body}`;
  const signature = await hmacSha256(secretBytes(secret), content);
  return `v1,${signature}`;
}

// SSRF guard, per the spec: HTTPS only, no redirects, and no private or local
// destinations. Workers cannot resolve DNS ahead of connecting, so the check
// is on the literal host. ChatGPT callbacks are their own public infrastructure,
// and anything exotic fails verification anyway.
export function callbackUrlError(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 2048) return "callback url must be a string";
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return "callback url is not a valid URL";
  }
  if (url.protocol !== "https:") return "callback url must use https";
  if (url.username || url.password) return "callback url must not embed credentials";
  const host = url.hostname.toLowerCase();
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) {
    return "callback url must not target a local host";
  }
  const ip = host.replace(/^\[|\]$/g, "");
  if (/^\d+\.\d+\.\d+\.\d+$/.test(ip)) {
    const parts = ip.split(".").map(Number);
    const [a, b] = parts as [number, number];
    if (a === 10 || a === 127 || a === 0 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254)) {
      return "callback url must not target a private address";
    }
  }
  if (ip === "::1" || ip.startsWith("fe80") || ip.startsWith("fc") || ip.startsWith("fd")) {
    return "callback url must not target a private address";
  }
  return null;
}

export interface SignedPostResult {
  ok: boolean;
  status: number;
  body: string;
}

export async function signedPost(sub: { id: string; callbackUrl: string; secret: string }, webhookId: string, body: string): Promise<SignedPostResult> {
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = await signRequest(sub.secret, webhookId, timestamp, body);
  const response = await fetch(sub.callbackUrl, {
    method: "POST",
    // "manual" rather than "error": Workers rejects redirect:"error" unless a
    // compatibility flag is on, and manual achieves the spec's no-redirect rule
    // anyway, because a 3xx is not a 2xx and therefore fails verification and
    // delivery the same way.
    redirect: "manual",
    signal: AbortSignal.timeout(10_000),
    headers: {
      "Content-Type": "application/json",
      "webhook-id": webhookId,
      "webhook-timestamp": String(timestamp),
      "webhook-signature": signature,
      "X-MCP-Subscription-Id": sub.id,
    },
    body,
  });
  const text = await response.text().catch(() => "");
  return { ok: response.ok, status: response.status, body: text.slice(0, 2000) };
}

export async function verifyCallback(sub: { id: string; callbackUrl: string; secret: string }): Promise<{ ok: true } | { ok: false; reason: string }> {
  const challenge = crypto.randomUUID();
  const webhookId = `msg_verification_${crypto.randomUUID().replace(/-/g, "")}`;
  const body = JSON.stringify({ type: "verification", challenge });
  let result: SignedPostResult;
  try {
    result = await signedPost(sub, webhookId, body);
  } catch (err) {
    return { ok: false, reason: `timeout or network error: ${err instanceof Error ? err.message : String(err)}`.slice(0, 200) };
  }
  if (!result.ok) return { ok: false, reason: `callback answered ${result.status}` };
  try {
    const parsed = JSON.parse(result.body) as { challenge?: unknown };
    if (parsed.challenge !== challenge) return { ok: false, reason: "challenge_failed" };
  } catch {
    return { ok: false, reason: "challenge_failed" };
  }
  return { ok: true };
}

// Enqueue one delivery per matching subscription, then let the caller attempt
// immediate dispatch fire-and-forget. Rows are written first so nothing is
// lost if the worker instance dies right after the mutation.
export async function fanOutEvent(
  store: EventStore,
  agentIds: Iterable<string>,
  workspaceId: string,
  eventName: string,
  data: Record<string, unknown>,
  filterKey?: { argument: string; value: string },
): Promise<EventDelivery[]> {
  const created: EventDelivery[] = [];
  for (const agentId of agentIds) {
    const subs = await store.listSubscriptionsForAgent(agentId);
    for (const sub of subs) {
      if (sub.eventName !== eventName) continue;
      if (filterKey) {
        try {
          const args = JSON.parse(sub.argumentsJson) as Record<string, unknown>;
          const filterValue = args[filterKey.argument];
          if (typeof filterValue === "string" && filterValue !== filterKey.value) continue;
        } catch {
          continue;
        }
      }
      const eventId = `evt_${crypto.randomUUID().replace(/-/g, "")}`;
      const event = {
        eventId,
        name: eventName,
        timestamp: nowIso(),
        data,
        cursor: null,
      };
      const delivery: EventDelivery = {
        id: newId("edl"),
        subscriptionId: sub.id,
        workspaceId,
        eventJson: JSON.stringify(event),
        status: "pending",
        attempts: 0,
        nextRetryAt: nowIso(),
        lastError: null,
        createdAt: nowIso(),
        deliveredAt: null,
      };
      await store.enqueueDelivery(delivery);
      created.push(delivery);
    }
  }
  return created;
}

export async function attemptDelivery(store: EventStore, sub: EventSubscription, delivery: EventDelivery): Promise<"delivered" | "retrying" | "failed"> {
  const event = JSON.parse(delivery.eventJson) as { eventId: string };
  let result: SignedPostResult;
  try {
    result = await signedPost(sub, event.eventId, delivery.eventJson);
  } catch (err) {
    result = { ok: false, status: 0, body: err instanceof Error ? err.message : String(err) };
  }

  const attempts = delivery.attempts + 1;
  if (result.ok) {
    await store.markDelivery(delivery.id, { status: "delivered", attempts, deliveredAt: nowIso(), lastError: null });
    return "delivered";
  }

  // 4xx means the receiver is telling us not to retry as-is. 429 and 5xx and
  // network failures retry through the backoff table.
  const permanent = result.status >= 400 && result.status < 500 && result.status !== 429;
  if (permanent || attempts >= DELIVERY_MAX_ATTEMPTS) {
    const error = `delivery failed permanently (${result.status}): ${result.body.slice(0, 200)}`;
    await store.markDelivery(delivery.id, { status: "failed", attempts, lastError: error });
    return "failed";
  }

  const delay = DELIVERY_RETRY_DELAYS_MS[Math.min(attempts - 1, DELIVERY_RETRY_DELAYS_MS.length - 1)]!;
  await store.markDelivery(delivery.id, {
    attempts,
    nextRetryAt: new Date(Date.now() + delay).toISOString(),
    lastError: `delivery attempt ${attempts} failed (${result.status})`.slice(0, 200),
  });
  return "retrying";
}

// Cron sweep: retry everything due. Subscriptions are fetched per delivery;
// a missing subscription means the user unsubscribed and the row is terminal.
export async function flushEventDeliveries(store: EventStore): Promise<{ delivered: number; retrying: number; failed: number }> {
  const due = await store.dueDeliveries(nowIso(), 100);
  const tally = { delivered: 0, retrying: 0, failed: 0 };
  for (const delivery of due) {
    const sub = await store.getSubscription(delivery.subscriptionId);
    if (!sub) {
      await store.markDelivery(delivery.id, { status: "failed", lastError: "subscription removed" });
      tally.failed += 1;
      continue;
    }
    const outcome = await attemptDelivery(store, sub, delivery);
    tally[outcome] += 1;
  }
  return tally;
}
