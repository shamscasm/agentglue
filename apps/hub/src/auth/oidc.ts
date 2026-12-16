// Google OIDC sign-in. The flow is server-side: start stores a single-use
// state and nonce, callback validates them, exchanges the code and verifies
// the identity token against Google's published keys. A local test identity
// provider exists for development and CI; it is impossible to enable in
// production because it requires both an explicit env flag and a loopback
// hostname, and the production deployment never carries the flag.

import { createHash, randomBytes } from "node:crypto";

function hash(value: string): string {
  return createHash("sha256").update(`agoidc:${value}`).digest("hex");
}

export interface OidcEnv {
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  AGENTGLUE_TEST_IDP?: string;
  HUB_BASE_URL?: string;
}

export function testIdpEnabled(env: OidcEnv, hostname: string): boolean {
  const loopback = hostname === "localhost" || hostname === "127.0.0.1";
  return env.AGENTGLUE_TEST_IDP === "local" && loopback;
}

interface VerifiedIdentity {
  issuer: string;
  subject: string;
  email?: string;
  emailVerified?: boolean;
  fullName?: string;
  picture?: string;
}

// --- start -----------------------------------------------------------------

export async function startOidc(db: D1Database, env: OidcEnv, request: Request): Promise<Response> {
  const url = new URL(request.url);
  const returnTo = sanitizeReturnTo(url.searchParams.get("return_to"));
  const state = randomBytes(18).toString("base64url");
  const nonce = randomBytes(18).toString("base64url");
  const now = new Date();
  const expires = new Date(now.getTime() + 10 * 60 * 1000);
  // attribution: the frontend passes along the UTM parameters it captured
  // on landing. only the five standard fields survive, length-capped.
  const utm: Record<string, string> = {};
  for (const key of ["utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content"]) {
    const value = url.searchParams.get(key);
    if (value && value.length <= 200) utm[key] = value;
  }
  const referrer = (url.searchParams.get("ref") ?? "").slice(0, 500) || null;
  const utmJson = Object.keys(utm).length ? JSON.stringify(utm) : null;
  const visitorId = (url.searchParams.get("vid") ?? "").slice(0, 64) || null;
  await db
    .prepare("INSERT INTO oidc_states (state_hash, nonce, return_to, expires_at, consumed_at, created_at, referrer, utm_json, visitor_id) VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?)")
    .bind(hash(state), nonce, returnTo, expires.toISOString(), now.toISOString(), referrer, utmJson, visitorId)
    .run();

  const redirectUri = `${url.origin}/auth/google/callback`;
  if (testIdpEnabled(env, url.hostname)) {
    const target = `${url.origin}/auth/test-idp/authorize?state=${encodeURIComponent(state)}&redirect_uri=${encodeURIComponent(redirectUri)}`;
    return Response.redirect(target, 302);
  }
  if (!env.GOOGLE_CLIENT_ID) {
    return new Response(JSON.stringify({ error: { code: "not_configured", message: "Google sign-in is not configured on this hub" } }), {
      status: 503,
      headers: { "content-type": "application/json" },
    });
  }
  const params = new URLSearchParams({
    client_id: env.GOOGLE_CLIENT_ID,
    redirect_uri: redirectUri,
    response_type: "code",
    scope: "openid email profile",
    state,
    nonce,
    access_type: "online",
    prompt: "select_account",
  });
  return Response.redirect(`https://accounts.google.com/o/oauth2/v2/auth?${params}`, 302);
}

function sanitizeReturnTo(raw: string | null): string {
  // same-origin paths only; anything else falls back to the dashboard root
  if (!raw || !raw.startsWith("/") || raw.startsWith("//")) return "/";
  return raw;
}

// --- callback ----------------------------------------------------------------

export async function finishOidc(
  db: D1Database,
  env: OidcEnv,
  request: Request,
): Promise<{ identity: VerifiedIdentity; returnTo: string; attribution?: { referrer: string | null; utmJson: string | null; visitorId: string | null } } | { error: string }> {
  const url = new URL(request.url);
  const state = url.searchParams.get("state") ?? "";
  const code = url.searchParams.get("code") ?? "";
  if (!state || !code) return { error: "missing state or code" };

  // consume the state exactly once
  const now = new Date().toISOString();
  const consumed = await db
    .prepare("UPDATE oidc_states SET consumed_at = ? WHERE state_hash = ? AND consumed_at IS NULL AND expires_at > ?")
    .bind(now, hash(state), now)
    .run();
  if (consumed.meta.changes !== 1) return { error: "sign-in state is expired or already used; start again" };
  const row = await db.prepare("SELECT nonce, return_to, referrer, utm_json, visitor_id FROM oidc_states WHERE state_hash = ?").bind(hash(state)).first<{ nonce: string; return_to: string; referrer: string | null; utm_json: string | null; visitor_id: string | null }>();
  if (!row) return { error: "sign-in state unknown" };
  const attribution = { referrer: row.referrer, utmJson: row.utm_json, visitorId: row.visitor_id };

  if (testIdpEnabled(env, url.hostname)) {
    // test provider codes are self-contained: test:<subject>:<nonce>
    const parts = code.split(":");
    if (parts.length !== 3 || parts[0] !== "test" || parts[2] !== row.nonce) return { error: "test provider code mismatch" };
    const subject = parts[1]!;
    return {
      identity: {
        issuer: "https://test-idp.local",
        subject,
        email: `${subject}@test.local`,
        emailVerified: true,
        fullName: subject.replace(/[-_]/g, " ").replace(/\b\w/g, (ch) => ch.toUpperCase()),
      },
      returnTo: row.return_to,
      attribution,
    };
  }

  const identity = await exchangeGoogleCode(env, code, `${url.origin}/auth/google/callback`, row.nonce);
  if (!identity) return { error: "identity verification failed" };
  return { identity, returnTo: row.return_to, attribution };
}

// Exchange the authorization code with Google and verify the resulting
// identity token: signature against Google's published keys, issuer,
// audience, expiry and the nonce we pinned at start. No claim is trusted
// before all of those pass.
async function exchangeGoogleCode(env: OidcEnv, code: string, redirectUri: string, expectedNonce: string): Promise<VerifiedIdentity | null> {
  if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET) return null;
  try {
    const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        code,
        client_id: env.GOOGLE_CLIENT_ID,
        client_secret: env.GOOGLE_CLIENT_SECRET,
        redirect_uri: redirectUri,
        grant_type: "authorization_code",
      }),
    });
    if (!tokenRes.ok) return null;
    const tokens = (await tokenRes.json()) as { id_token?: string };
    if (!tokens.id_token) return null;
    return await verifyGoogleIdToken(tokens.id_token, env.GOOGLE_CLIENT_ID, expectedNonce);
  } catch {
    return null;
  }
}

function decodeJwtSegment<T>(segment: string): T | null {
  try {
    return JSON.parse(atob(segment.replace(/-/g, "+").replace(/_/g, "/"))) as T;
  } catch {
    return null;
  }
}

async function verifyGoogleIdToken(idToken: string, clientId: string, expectedNonce: string): Promise<VerifiedIdentity | null> {
  const parts = idToken.split(".");
  if (parts.length !== 3) return null;
  const header = decodeJwtSegment<{ alg?: string; kid?: string }>(parts[0]!);
  const payload = decodeJwtSegment<{ iss?: string; sub?: string; aud?: string; exp?: number; nonce?: string; email?: string; email_verified?: boolean; name?: string; picture?: string }>(parts[1]!);
  if (!header || !payload || header.alg !== "RS256" || !header.kid) return null;
  if (payload.iss !== "https://accounts.google.com" && payload.iss !== "accounts.google.com") return null;
  if (payload.aud !== clientId) return null;
  if (!payload.exp || payload.exp * 1000 < Date.now()) return null;
  if (payload.nonce !== expectedNonce) return null;
  if (!payload.sub) return null;

  // verify the signature against Google's rotating key set
  const jwksRes = await fetch("https://www.googleapis.com/oauth2/v3/certs");
  if (!jwksRes.ok) return null;
  const jwks = (await jwksRes.json()) as { keys?: Array<JsonWebKey & { kid?: string }> };
  const jwk = (jwks.keys ?? []).find((k) => k.kid === header.kid);
  if (!jwk) return null;
  try {
    const key = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
    const data = new TextEncoder().encode(`${parts[0]}.${parts[1]}`);
    const signature = Uint8Array.from(atob(parts[2]!.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
    const valid = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, signature, data);
    if (!valid) return null;
  } catch {
    return null;
  }
  return {
    issuer: payload.iss!,
    subject: payload.sub,
    email: payload.email,
    emailVerified: payload.email_verified === true,
    fullName: payload.name,
    picture: payload.picture,
  };
}

// --- test identity provider --------------------------------------------------
// Mounted only when testIdpEnabled is true. It simulates the provider side of
// the redirect dance so the full owner flow (provisioning, sessions, cookies)
// is testable end to end without Google credentials.

export async function testIdpAuthorize(db: D1Database, env: OidcEnv, request: Request): Promise<Response> {
  const url = new URL(request.url);
  if (!testIdpEnabled(env, url.hostname)) {
    return new Response(JSON.stringify({ error: { code: "not_found", message: "not found" } }), { status: 404, headers: { "content-type": "application/json" } });
  }
  const state = url.searchParams.get("state") ?? "";
  const redirectUri = url.searchParams.get("redirect_uri") ?? "";
  if (!state || !redirectUri) return new Response("bad request", { status: 400 });
  const subject = url.searchParams.get("subject") ?? "test-owner";
  // the nonce is looked up from the state so the callback can verify binding
  const row = await db.prepare("SELECT nonce FROM oidc_states WHERE state_hash = ?").bind(hash(state)).first<{ nonce: string }>();
  if (!row) return new Response("unknown state", { status: 400 });
  const code = `test:${subject}:${row.nonce}`;
  const target = `${redirectUri}?state=${encodeURIComponent(state)}&code=${encodeURIComponent(code)}`;
  return Response.redirect(target, 302);
}
