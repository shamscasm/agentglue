import type { WakeResult } from "@stickyagents/shared";

// Shared HTTP plumbing for wake adapters. Every outbound call is a POST with
// an 8 second timeout, and every failure is classified the same way:
// 4xx (except 408 and 429) is permanent, 5xx and network errors are retryable.
export const WAKE_TIMEOUT_MS = 8000;

export function permanent(error: string): WakeResult {
  return { ok: false, error, permanent: true };
}

export function retryable(error: string): WakeResult {
  return { ok: false, error, permanent: false };
}

function errMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

// POST a string body and classify the outcome. Never throws.
export async function postWake(
  url: string,
  init: { headers: Record<string, string>; body: string },
): Promise<WakeResult> {
  let res: Response;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: init.headers,
      body: init.body,
      signal: AbortSignal.timeout(WAKE_TIMEOUT_MS),
    });
  } catch (err) {
    return retryable(`network error: ${errMessage(err)}`);
  }
  if (res.ok) return { ok: true };
  let detail = "";
  try {
    detail = (await res.text()).slice(0, 200).replace(/\s+/g, " ").trim();
  } catch {
    detail = "";
  }
  const error = detail ? `http ${res.status}: ${detail}` : `http ${res.status}`;
  const isPermanent = res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429;
  return isPermanent ? permanent(error) : retryable(error);
}

export function jsonHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return { "content-type": "application/json", ...extra };
}

export async function hmacSha256Hex(secret: string, body: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
