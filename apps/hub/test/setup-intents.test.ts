import { describe, expect, it } from "vitest";
import { createD1Store } from "../src/store/d1Store.js";
import { createTestD1 } from "./testD1.js";
import { createAuthRouter } from "../src/api/auth.js";
import type { Env } from "../src/env.js";

// Setup intents: a same-browser signal carried by cookie that preselects
// team and agent on the consent page. Verified through the real auth router:
// sign-in, intent creation, consent render, approval consumption.

const BASE = "http://localhost";

function makeEnv(): Env {
  return { HUB_NAME: "agentglue-test", AGENTLE_TEST_IDP: "local", AGENTGLUE_TEST_IDP: "local" } as unknown as Env;
}

function setup() {
  const db = createTestD1();
  const store = createD1Store(db);
  const router = createAuthRouter({ store, db });
  const env = makeEnv();
  return { db, store, router, env };
}

async function call(router: ReturnType<typeof createAuthRouter>, env: Env, path: string, init: RequestInit = {}, cookie?: string): Promise<Response> {
  const headers = new Headers(init.headers ?? {});
  if (cookie) headers.set("cookie", cookie);
  return router.fetch(new Request(`${BASE}${path}`, { ...init, headers }), env, {} as never);
}

function cookieFrom(res: Response): string {
  const setCookie = res.headers.get("set-cookie") ?? "";
  const match = /ag_session=([^;]+)/.exec(setCookie);
  return match ? `ag_session=${match[1]}` : "";
}

async function signIn(router: ReturnType<typeof createAuthRouter>, env: Env, subject = "intent-owner"): Promise<{ cookie: string }> {
  const start = await call(router, env, "/auth/google/start");
  const toTestIdp = new URL(start.headers.get("location")!);
  toTestIdp.searchParams.set("subject", subject);
  const providerRes = await router.fetch(new Request(toTestIdp.toString()), env, {} as never);
  const toCallback = new URL(providerRes.headers.get("location")!);
  const callbackRes = await router.fetch(new Request(toCallback.toString()), env, {} as never);
  return { cookie: cookieFrom(callbackRes) };
}

async function registerAndAuthorizeUrl(router: ReturnType<typeof createAuthRouter>, env: Env, cookie: string, clientName = "ChatGPT"): Promise<string> {
  const reg = await call(router, env, "/oauth/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: clientName, redirect_uris: ["https://chatgpt.com/callback"] }),
  }, cookie);
  const client = (await reg.json()) as { client_id: string };
  return `/oauth/authorize?response_type=code&client_id=${client.client_id}&redirect_uri=${encodeURIComponent("https://chatgpt.com/callback")}&state=xyz`;
}

describe("setup intents", () => {
  it("creating an intent sets the same-browser cookie and requires membership", async () => {
    const { router, env } = setup();
    const { cookie } = await signIn(router, env);
    const session = await call(router, env, "/api/v2/session", {}, cookie);
    const { workspaces } = (await session.json()) as { workspaces: { id: string }[] };
    const wid = workspaces[0]!.id;

    const res = await call(router, env, `/api/v2/workspaces/${wid}/setup-intents`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ provider: "chatgpt" }),
    }, cookie);
    expect(res.status).toBe(201);
    const body = (await res.json()) as { id: string; expiresAt: string };
    expect(body.id).toBeTruthy();
    expect(res.headers.get("set-cookie")).toContain("ag_setup_intent=");
    expect(res.headers.get("set-cookie")).toContain("HttpOnly");

    const foreign = await call(router, env, `/api/v2/workspaces/ws_nonexistent/setup-intents`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ provider: "chatgpt" }),
    }, cookie);
    expect(foreign.status).toBe(403);
  });

  it("the consent page preselects the intent's team when exactly one matches", async () => {
    const { router, env } = setup();
    const { cookie } = await signIn(router, env);
    const session = await call(router, env, "/api/v2/session", {}, cookie);
    const { workspaces } = (await session.json()) as { workspaces: { id: string }[] };
    const wid = workspaces[0]!.id;

    const created = await call(router, env, `/api/v2/workspaces/${wid}/setup-intents`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ provider: "chatgpt" }),
    }, cookie);
    const intent = (await created.json()) as { id: string };

    const authUrl = await registerAndAuthorizeUrl(router, env, cookie);
    const consent = await call(router, env, authUrl, {}, `${cookie}; ag_setup_intent=${intent.id}`);
    expect(consent.status).toBe(200);
    const html = await consent.text();
    expect(html).toContain(`value="${wid}" selected`);
  });

  it("a missing or foreign intent preselects nothing", async () => {
    const { router, env } = setup();
    const { cookie } = await signIn(router, env);
    const authUrl = await registerAndAuthorizeUrl(router, env, cookie);
    const consent = await call(router, env, authUrl, {}, `${cookie}; ag_setup_intent=does-not-exist`);
    const html = await consent.text();
    expect(html).not.toContain(" selected");
  });

  it("an expired intent preselects nothing", async () => {
    const { router, env, db } = setup();
    const { cookie } = await signIn(router, env);
    const session = await call(router, env, "/api/v2/session", {}, cookie);
    const { workspaces } = (await session.json()) as { workspaces: { id: string }[] };
    const wid = workspaces[0]!.id;
    const created = await call(router, env, `/api/v2/workspaces/${wid}/setup-intents`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ provider: "chatgpt" }),
    }, cookie);
    const intent = (await created.json()) as { id: string };
    await db.prepare("UPDATE setup_intents SET expires_at = ? WHERE id = ?").bind(new Date(Date.now() - 1000).toISOString(), intent.id).run();
    const authUrl = await registerAndAuthorizeUrl(router, env, cookie);
    const consent = await call(router, env, authUrl, {}, `${cookie}; ag_setup_intent=${intent.id}`);
    const html = await consent.text();
    expect(html).not.toContain(" selected");
  });

  it("approval consumes the intent so later installs never inherit it", async () => {
    const { router, env, db } = setup();
    const { cookie } = await signIn(router, env);
    const session = await call(router, env, "/api/v2/session", {}, cookie);
    const { workspaces } = (await session.json()) as { workspaces: { id: string }[] };
    const wid = workspaces[0]!.id;
    const created = await call(router, env, `/api/v2/workspaces/${wid}/setup-intents`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ provider: "chatgpt" }),
    }, cookie);
    const intent = (await created.json()) as { id: string };

    // approve through the real form post
    const reg = await call(router, env, "/oauth/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_name: "ChatGPT", redirect_uris: ["https://chatgpt.com/callback"] }),
    }, cookie);
    const client = (await reg.json()) as { client_id: string };
    const form = new URLSearchParams({
      client_id: client.client_id,
      redirect_uri: "https://chatgpt.com/callback",
      state: "xyz",
      scope: "agent",
      workspace_id: wid,
      agent_name: "ChatGPT",
      platform_hint: "chatgpt",
    });
    const approve = await call(router, env, "/oauth/authorize/approve", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: form.toString(),
    }, `${cookie}; ag_setup_intent=${intent.id}`);
    expect(approve.status).toBe(302);
    const row = await db.prepare("SELECT consumed_at FROM setup_intents WHERE id = ?").bind(intent.id).first<{ consumed_at: string | null }>();
    expect(row?.consumed_at).toBeTruthy();
  });
});
