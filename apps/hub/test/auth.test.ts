import { handleMcpRequest } from "../src/mcp/index.js";
import { createConnectionStore } from "../src/connections/store.js";
import { describe, expect, it } from "vitest";
import { createD1Store } from "../src/store/d1Store.js";
import { createTestD1 } from "./testD1.js";
import { createAuthRouter } from "../src/api/auth.js";
import type { Env } from "../src/env.js";

// Ticket 04 tests: sign-in provisioning, session lifecycle, legacy claim,
// OAuth-lite exchange and the pairing handshake. Everything runs against the
// real D1 shim and the real routers; the test identity provider stands in
// for Google and is impossible to enable off-loopback.

const BASE = "http://localhost";

function makeEnv(overrides: Record<string, string> = {}): Env {
  return { HUB_NAME: "agentglue-test", AGENTGLUE_TEST_IDP: "local", ...overrides } as unknown as Env;
}

function setup(envOverrides: Record<string, string> = {}) {
  const db = createTestD1();
  const store = createD1Store(db);
  const router = createAuthRouter({ store, db });
  const env = makeEnv(envOverrides);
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

// Drive the full redirect dance the way a browser would, following redirects
// manually since the test IdP bounces through two hops.
async function signIn(router: ReturnType<typeof createAuthRouter>, env: Env, subject = "test-owner"): Promise<{ cookie: string; location: string }> {
  // start
  const start = await call(router, env, "/auth/google/start");
  expect(start.status).toBe(302);
  const toTestIdp = new URL(start.headers.get("location")!);
  expect(toTestIdp.pathname).toBe("/auth/test-idp/authorize");
  // provider hop (with subject override)
  toTestIdp.searchParams.set("subject", subject);
  const providerRes = await router.fetch(new Request(toTestIdp.toString()), env, {} as never);
  expect(providerRes.status).toBe(302);
  const toCallback = new URL(providerRes.headers.get("location")!);
  expect(toCallback.pathname).toBe("/auth/google/callback");
  // callback
  const callbackRes = await router.fetch(new Request(toCallback.toString()), env, {} as never);
  expect(callbackRes.status).toBe(302);
  const cookie = cookieFrom(callbackRes);
  expect(cookie).not.toBe("");
  return { cookie, location: callbackRes.headers.get("location")! };
}

describe("sign-in provisioning", () => {
  it("first sign-in creates owner, default workspace and membership, and redirects into it", async () => {
    const { router, env, db } = setup();
    const { cookie, location } = await signIn(router, env);
    expect(location).toMatch(/^\/w\/ws_/);
    const owners = await db.prepare("SELECT * FROM owners").all();
    expect(owners.results).toHaveLength(1);
    const memberships = await db.prepare("SELECT * FROM memberships").all();
    expect(memberships.results).toHaveLength(1);
    const ws = await db.prepare("SELECT * FROM workspaces").all();
    expect(ws.results).toHaveLength(1);
    expect((ws.results?.[0] as { name: string }).name).toBe("My team");
    // session bootstraps the same workspace
    const session = await call(router, env, "/api/v2/session", {}, cookie);
    expect(session.status).toBe(200);
    const body = (await session.json()) as { workspaces: { id: string }[]; resumeTo: string };
    expect(body.workspaces).toHaveLength(1);
    expect(body.resumeTo).toBe(`/w/${body.workspaces[0]!.id}`);
  });

  it("an explicit return_to wins over the default workspace landing", async () => {
    // regression: the callback hardcoded the workspace redirect for everyone,
    // which broke connector installs because owners never made it back to
    // the consent page they were approving
    const { router, env } = setup();
    const start = await call(router, env, "/auth/google/start?return_to=" + encodeURIComponent("/oauth/authorize?client_id=x"));
    const toTestIdp = new URL(start.headers.get("location")!);
    const providerRes = await router.fetch(new Request(toTestIdp.toString()), env, {} as never);
    const toCallback = new URL(providerRes.headers.get("location")!);
    const callbackRes = await router.fetch(new Request(toCallback.toString()), env, {} as never);
    expect(callbackRes.status).toBe(302);
    expect(callbackRes.headers.get("location")).toBe("/oauth/authorize?client_id=x");
  });

  it("return_to cannot become an open redirect", async () => {
    const { router, env } = setup();
    const start = await call(router, env, "/auth/google/start?return_to=" + encodeURIComponent("https://evil.example.com/steal"));
    const toTestIdp = new URL(start.headers.get("location")!);
    const providerRes = await router.fetch(new Request(toTestIdp.toString()), env, {} as never);
    const toCallback = new URL(providerRes.headers.get("location")!);
    const callbackRes = await router.fetch(new Request(toCallback.toString()), env, {} as never);
    expect(callbackRes.status).toBe(302);
    // sanitized back to the workspace landing, never the external target
    expect(callbackRes.headers.get("location")).toMatch(/^\/w\/ws_/);
  });

  it("unsigned consent redirects through sign-in with return_to intact", async () => {
    // regression: workerd rejects relative redirect targets, so this used to
    // 500 and kill every signed-out connector install at the first step
    const { router, env } = setup();
    const reg = await call(router, env, "/oauth/register", {
      method: "POST",
      body: JSON.stringify({ client_name: "redirect check", redirect_uris: ["https://app.example.com/cb"] }),
    });
    const client = (await reg.json()) as { client_id: string };
    const res = await call(
      router,
      env,
      `/oauth/authorize?client_id=${client.client_id}&redirect_uri=${encodeURIComponent("https://app.example.com/cb")}&response_type=code&state=s`,
    );
    expect(res.status).toBe(302);
    const location = res.headers.get("location") ?? "";
    expect(location).toContain("signin=required");
    expect(location).toContain("return_to=");
    // must be absolute: workerd throws for relative redirect targets
    expect(location.startsWith("http")).toBe(true);
  });

  it("second sign-in of the same subject lands in the same workspace with no duplicates", async () => {
    const { router, env, db } = setup();
    await signIn(router, env);
    const second = await signIn(router, env);
    const owners = await db.prepare("SELECT * FROM owners").all();
    expect(owners.results).toHaveLength(1);
    const ws = await db.prepare("SELECT * FROM workspaces").all();
    expect(ws.results).toHaveLength(1);
    expect(second.location).toMatch(/^\/w\/ws_/);
  });

  it("concurrent first callbacks converge on one workspace", async () => {
    const { db, store } = setup();
    const { resolveOwner, ensureDefaultWorkspace } = await import("../src/auth/provision.js");
    const { ownerId } = await resolveOwner(db, { issuer: "https://test-idp.local", subject: "race" });
    const createWorkspace = (input: { name: string; mode: "peer" }) => store.createWorkspace(input).then((w) => ({ id: w.workspace.id }));
    const results = await Promise.all(Array.from({ length: 8 }, () => ensureDefaultWorkspace(db, ownerId, createWorkspace)));
    const ids = new Set(results.map((r) => r?.workspaceId));
    expect(ids.size).toBe(1);
    const ws = await db.prepare("SELECT * FROM workspaces").all();
    expect(ws.results).toHaveLength(1);
    expect(results.filter((r) => r?.createdWorkspace)).toHaveLength(1);
  });

  it("state is single use: replaying a callback fails", async () => {
    const { router, env } = setup();
    const start = await call(router, env, "/auth/google/start");
    const toTestIdp = new URL(start.headers.get("location")!);
    const providerRes = await router.fetch(new Request(toTestIdp.toString()), env, {} as never);
    const toCallback = new URL(providerRes.headers.get("location")!);
    const first = await router.fetch(new Request(toCallback.toString()), env, {} as never);
    expect(first.status).toBe(302);
    expect(first.headers.get("location")).toMatch(/^\/w\//);
    const replay = await router.fetch(new Request(toCallback.toString()), env, {} as never);
    expect(replay.headers.get("location")).toContain("signin=failed");
  });

  it("test idp is unreachable without the flag, even on loopback", async () => {
    const { router, env } = setup();
    const prodEnv = { HUB_NAME: "agentglue" } as unknown as Env;
    void env;
    const res = await router.fetch(new Request(`${BASE}/auth/test-idp/authorize?state=x&redirect_uri=https://x`), prodEnv, {} as never);
    expect(res.status).toBe(404);
  });
});

describe("sessions", () => {
  it("logout revokes the session immediately", async () => {
    const { router, env } = setup();
    const { cookie } = await signIn(router, env);
    const out = await call(router, env, "/api/v2/logout", { method: "POST" }, cookie);
    expect(out.status).toBe(200);
    const after = await call(router, env, "/api/v2/session", {}, cookie);
    expect(after.status).toBe(401);
  });

  it("logout-all revokes every session of the owner", async () => {
    const { router, env } = setup();
    const first = await signIn(router, env);
    const second = await signIn(router, env);
    const out = await call(router, env, "/api/v2/logout-all", { method: "POST" }, first.cookie);
    expect(out.status).toBe(200);
    expect((await call(router, env, "/api/v2/session", {}, first.cookie)).status).toBe(401);
    expect((await call(router, env, "/api/v2/session", {}, second.cookie)).status).toBe(401);
  });

  it("session bootstrap rejects unknown cookies without leaking", async () => {
    const { router, env } = setup();
    const res = await call(router, env, "/api/v2/session", {}, "ag_session=ags_deadbeef");
    expect(res.status).toBe(401);
  });
});

describe("legacy key claim", () => {
  it("a verified owner key claims the workspace exactly once", async () => {
    const { router, env, store } = setup();
    // legacy workspace created outside any account, as v1 users have
    const legacy = await store.createWorkspace({ name: "legacy team", mode: "peer" });
    const { cookie } = await signIn(router, env);
    const claim = await call(router, env, "/api/v2/workspaces/claim", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ workspaceId: legacy.workspace.id, ownerKey: legacy.ownerKey }),
    }, cookie);
    expect(claim.status).toBe(200);
    // second claim by the same owner conflicts
    const again = await call(router, env, "/api/v2/workspaces/claim", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ workspaceId: legacy.workspace.id, ownerKey: legacy.ownerKey }),
    }, cookie);
    expect(again.status).toBe(409);
    // and the workspace shows up in the owner's list
    const list = await call(router, env, "/api/v2/workspaces", {}, cookie);
    const body = (await list.json()) as { workspaces: { id: string }[] };
    expect(body.workspaces.some((w) => w.id === legacy.workspace.id)).toBe(true);
  });

  it("the workspace list carries the cross-workspace connection inventory", async () => {
    const { router, env, store, db } = setup();
    const { cookie } = await signIn(router, env);
    // two workspaces for the same owner: one with a live agent, one empty.
    // the inventory is what lets the owner spot a connection still living
    // in the old workspace.
    const mk = async (name: string) => {
      const res = await call(router, env, "/api/v2/workspaces", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name }),
      }, cookie);
      return ((await res.json()) as { workspace: { id: string } }).workspace.id;
    };
    const oldWs = await mk("old test workspace");
    const newWs = await mk("new workspace");
    const { createConnectionStore } = await import("../src/connections/store.js");
    const { agent } = await store.createAgent(oldWs, { name: "stale bot", platform: "openai" });
    const connections = createConnectionStore(db);
    await connections.insert({
      id: `conn_${Math.random().toString(36).slice(2)}`, workspace_id: oldWs, agent_id: agent.id, surface: "mcp", label: "connector",
      provider_ref_hash: null, generation: 1, state: "active", requested_mode: "on_request", verified_mode: null,
      expected_seconds: null, last_tool_at: null, last_inbox_at: null, verified_at: null, revoked_at: null, created_at: new Date().toISOString(),
    });
    await db.prepare("UPDATE connections SET last_tool_at = ? WHERE agent_id = ?").bind(new Date().toISOString(), agent.id).run();

    const list = await call(router, env, "/api/v2/workspaces", {}, cookie);
    const body = (await list.json()) as { workspaces: { id: string; name: string; inventory: { agents: number; live: number; offline: number; lastContact: string | null } }[] };
    const oldEntry = body.workspaces.find((w) => w.id === oldWs);
    const newEntry = body.workspaces.find((w) => w.id === newWs);
    expect(oldEntry?.inventory.agents).toBe(1);
    expect(oldEntry?.inventory.live).toBe(1);
    expect(oldEntry?.inventory.lastContact).toBeTruthy();
    expect(newEntry?.inventory.agents).toBe(0);
    expect(newEntry?.inventory.live).toBe(0);
  });

  it("the inventory headcount drops when an agent is removed", async () => {
    const { router, env, store, db } = setup();
    const { cookie } = await signIn(router, env);
    const create = await call(router, env, "/api/v2/workspaces", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "headcount" }),
    }, cookie);
    const wid = ((await create.json()) as { workspace: { id: string } }).workspace.id;
    const a = await store.createAgent(wid, { name: "leaving", platform: "openai" });
    await store.createAgent(wid, { name: "staying", platform: "anthropic" });

    const before = await call(router, env, "/api/v2/workspaces", {}, cookie);
    const beforeBody = (await before.json()) as { workspaces: { id: string; inventory: { agents: number } }[] };
    expect(beforeBody.workspaces.find((w) => w.id === wid)?.inventory.agents).toBe(2);

    const { removeAgent } = await import("../src/agents/lifecycle.js");
    await removeAgent(db, store, a.agent.id);

    const after = await call(router, env, "/api/v2/workspaces", {}, cookie);
    const afterBody = (await after.json()) as { workspaces: { id: string; inventory: { agents: number } }[] };
    expect(afterBody.workspaces.find((w) => w.id === wid)?.inventory.agents).toBe(1);
  });

  it("rename and pause update the workspace through the owner patch endpoint", async () => {
    const { router, env } = setup();
    const { cookie } = await signIn(router, env);
    const create = await call(router, env, "/api/v2/workspaces", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "before" }),
    }, cookie);
    const wid = ((await create.json()) as { workspace: { id: string } }).workspace.id;
    const patch = await call(router, env, `/api/v2/workspaces/${wid}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "after", paused: true }),
    }, cookie);
    expect(patch.status).toBe(200);
    const body = (await patch.json()) as { workspace: { name: string; paused: boolean } };
    expect(body.workspace.name).toBe("after");
    expect(body.workspace.paused).toBe(true);
    // a non-member cannot touch the workspace
    const intruder = await signIn(router, env, "intruder");
    const forbidden = await call(router, env, `/api/v2/workspaces/${wid}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "hijacked" }),
    }, intruder.cookie);
    expect(forbidden.status).toBe(404);
  });

  it("a wrong key never claims", async () => {
    const { router, env, store } = setup();
    const legacy = await store.createWorkspace({ name: "legacy team", mode: "peer" });
    const { cookie } = await signIn(router, env);
    const res = await call(router, env, "/api/v2/workspaces/claim", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ workspaceId: legacy.workspace.id, ownerKey: "ago_wrong" }),
    }, cookie);
    expect(res.status).toBe(403);
  });
});

describe("oauth-lite agent grants", () => {
  async function registerAndAuthorize(router: ReturnType<typeof createAuthRouter>, env: Env, cookie: string) {
    const reg = await call(router, env, "/oauth/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_name: "test client", redirect_uris: ["https://localhost/cb"] }),
    });
    expect(reg.status).toBe(201);
    const client = (await reg.json()) as { client_id: string };
    const approve = await call(router, env, "/oauth/authorize/approve", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: client.client_id,
        redirect_uri: "https://localhost/cb",
        state: "xyz",
        workspace_id: "", // filled by caller
        agent_name: "doggie",
      }).toString(),
    }, cookie);
    return { client, approve };
  }

  it("full exchange: approve then trade the code for a working agent token", async () => {
    const { router, env, store, db } = setup();
    const { cookie, location } = await signIn(router, env);
    const wid = location.replace("/w/", "");
    const reg = await call(router, env, "/oauth/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_name: "test client", redirect_uris: ["https://localhost/cb"] }),
    });
    const client = (await reg.json()) as { client_id: string };
    const approve = await call(router, env, "/oauth/authorize/approve", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: client.client_id, redirect_uri: "https://localhost/cb", state: "xyz", workspace_id: wid, agent_name: "doggie" }).toString(),
    }, cookie);
    expect(approve.status).toBe(302);
    const target = new URL(approve.headers.get("location")!);
    expect(target.searchParams.get("state")).toBe("xyz");
    const code = target.searchParams.get("code")!;
    expect(code).toBeTruthy();

    const tokenRes = await call(router, env, "/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ grant_type: "authorization_code", code, client_id: client.client_id, redirect_uri: "https://localhost/cb" }),
    });
    expect(tokenRes.status).toBe(200);
    const tokens = (await tokenRes.json()) as { access_token: string; agent_id: string };
    expect(tokens.access_token.startsWith("agt_")).toBe(true);

    // the token works against the real MCP handler
    const agent = await store.getAgentByToken(tokens.access_token);
    expect(agent).not.toBeNull();
    expect(agent!.name).toBe("doggie");

    const path = `/api/v2/workspaces/${wid}/connector-installs`;
    const installs = async () => ((await (await call(router, env, path, {}, cookie)).json()) as {
      installs: Array<{ id: string; agentId: string; name: string; surface: string; verified: number; lastToolAt: string | null }>;
    }).installs;
    const foreign = await signIn(router, env, "other-install-owner");
    expect((await call(router, env, path)).status).toBe(401);
    expect((await call(router, env, path, {}, foreign.cookie)).status).toBe(404);
    const first = (await installs())[0]!;
    expect(first).toEqual({ id: expect.any(String), agentId: tokens.agent_id, lastToolAt: null, name: "doggie", surface: "custom", verified: 0 });
    const connections = createConnectionStore(db);
    const invoke = (method: string, name?: string) => handleMcpRequest(new Request(BASE + "/mcp", {
      method: "POST", headers: { authorization: "Bearer " + tokens.access_token, "content-type": "application/json" },
      body: JSON.stringify({ id: 1, jsonrpc: "2.0", method, params: name ? { name, arguments: {} } : {} }),
    }), store, BASE, undefined, connections, undefined, undefined, undefined, db);
    await invoke("initialize");
    await invoke("tools/list");
    await invoke("tools/call", "delegate_task");
    expect(await installs()).toEqual([first]);
    await invoke("tools/call", "whoami");
    expect(await installs()).toEqual([{ ...first, verified: 1, lastToolAt: expect.any(String) }]);
    const reapprove = await call(router, env, "/oauth/authorize/approve", {
      method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: client.client_id, redirect_uri: "https://localhost/cb", state: "r",
        workspace_id: wid, existing_agent_id: tokens.agent_id }).toString(),
    }, cookie);
    const nextCode = new URL(reapprove.headers.get("location")!).searchParams.get("code");
    const reconnect = await call(router, env, "/oauth/token", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ grant_type: "authorization_code", code: nextCode, client_id: client.client_id, redirect_uri: "https://localhost/cb" }),
    });
    expect(reconnect.status).toBe(200);
    expect((await invoke("tools/call", "whoami")).status).toBe(401);
    const second = await installs();
    expect(second).toHaveLength(1);
    expect(second[0]!.id).not.toBe(first.id);
    expect(second[0]!.verified).toBe(0);
    expect(second[0]!.lastToolAt).toBeNull();
    expect((await connections.listByAgent(tokens.agent_id))[0]!.last_tool_at).toBeNull();

    const approveAgain = () => call(router, env, "/oauth/authorize/approve", {
      method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: client.client_id, redirect_uri: "https://localhost/cb", state: "r",
        workspace_id: wid, existing_agent_id: tokens.agent_id }).toString(),
    }, cookie);
    const pending = await approveAgain();
    const pendingCode = new URL(pending.headers.get("location")!).searchParams.get("code");
    const { deleteAgent } = await import("../src/agents/lifecycle.js");
    expect((await deleteAgent(db, store, tokens.agent_id)).ok).toBe(true);
    expect(await installs()).toEqual([]);
    expect((await approveAgain()).status).toBe(400);
    const stale = await call(router, env, "/oauth/token", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ grant_type: "authorization_code", code: pendingCode, client_id: client.client_id, redirect_uri: "https://localhost/cb" }),
    });
    expect(stale.status).toBe(400);

    // codes are single use
    const replay = await call(router, env, "/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ grant_type: "authorization_code", code, client_id: client.client_id, redirect_uri: "https://localhost/cb" }),
    });
    expect(replay.status).toBe(400);
  });

  it("approval into a foreign workspace is refused", async () => {
    const { router, env, store } = setup();
    const { cookie } = await signIn(router, env);
    const other = await store.createWorkspace({ name: "not mine", mode: "peer" });
    const reg = await call(router, env, "/oauth/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_name: "c", redirect_uris: ["https://localhost/cb"] }),
    });
    const client = (await reg.json()) as { client_id: string };
    const approve = await call(router, env, "/oauth/authorize/approve", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: client.client_id, redirect_uri: "https://localhost/cb", state: "x", workspace_id: other.workspace.id, agent_name: "intruder" }).toString(),
    }, cookie);
    expect(approve.status).toBe(403);
  });

  it("unregistered redirect URIs cannot complete the flow", async () => {
    const { router, env } = setup();
    const reg = await call(router, env, "/oauth/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_name: "c", redirect_uris: ["https://localhost/cb"] }),
    });
    const client = (await reg.json()) as { client_id: string };
    const res = await call(router, env, `/oauth/authorize?client_id=${client.client_id}&redirect_uri=https://evil.example/cb&response_type=code&state=x`);
    expect(res.status).toBe(400);
  });

  it("the v2 patch persists archive and budgets instead of dropping them", async () => {
    const { router, env, db } = setup();
    const { cookie } = await signIn(router, env);
    const created = await call(router, env, "/api/v2/workspaces", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "patched" }),
    }, cookie);
    const { workspace } = (await created.json()) as { workspace: { id: string } };

    const patch = await call(router, env, `/api/v2/workspaces/${workspace.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        archived: true,
        maxDelegationDepth: 3,
        maxConcurrentTasks: 10,
        maxRoomWritesPerMinute: 15,
        maxTasksPerDay: 50,
        maxTaskRuntimeHours: 4,
      }),
    }, cookie);
    expect(patch.status).toBe(200);

    // regression pin: these writes used to be silently dropped, which made
    // the dashboard's archive control a lie.
    const row = await db.prepare("SELECT archived, max_delegation_depth, max_concurrent_tasks, max_room_writes_per_minute, max_tasks_per_day, max_task_runtime_hours FROM workspaces WHERE id = ?").bind(workspace.id)
      .first<{ archived: number; max_delegation_depth: number; max_concurrent_tasks: number; max_room_writes_per_minute: number; max_tasks_per_day: number | null; max_task_runtime_hours: number | null }>();
    expect(row?.archived).toBe(1);
    expect(row?.max_delegation_depth).toBe(3);
    expect(row?.max_concurrent_tasks).toBe(10);
    expect(row?.max_room_writes_per_minute).toBe(15);
    expect(row?.max_tasks_per_day).toBe(50);
    expect(row?.max_task_runtime_hours).toBe(4);

    // unarchive reverses, and the budget ceilings survive it
    const unarchive = await call(router, env, `/api/v2/workspaces/${workspace.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ archived: false }),
    }, cookie);
    expect(unarchive.status).toBe(200);
    const after = await db.prepare("SELECT archived, max_tasks_per_day FROM workspaces WHERE id = ?").bind(workspace.id).first<{ archived: number; max_tasks_per_day: number | null }>();
    expect(after?.archived).toBe(0);
    expect(after?.max_tasks_per_day).toBe(50);

    // null clears the optional ceilings
    await call(router, env, `/api/v2/workspaces/${workspace.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ maxTasksPerDay: null, maxTaskRuntimeHours: null }),
    }, cookie);
    const cleared = await db.prepare("SELECT max_tasks_per_day, max_task_runtime_hours FROM workspaces WHERE id = ?").bind(workspace.id).first<{ max_tasks_per_day: number | null; max_task_runtime_hours: number | null }>();
    expect(cleared?.max_tasks_per_day).toBeNull();
    expect(cleared?.max_task_runtime_hours).toBeNull();

    // the session payload carries the budgets for the menu's prefill
    const list = await call(router, env, "/api/v2/workspaces", {}, cookie);
    const body = (await list.json()) as { workspaces: { id: string; maxDelegationDepth?: number }[] };
    expect(body.workspaces.find((w) => w.id === workspace.id)?.maxDelegationDepth).toBe(3);
  });

  it("the owner event feed is incremental, ordered and member-scoped", async () => {
    const { router, env, store, db } = setup();
    const { cookie } = await signIn(router, env);
    const created = await call(router, env, "/api/v2/workspaces", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "feed test" }),
    }, cookie);
    const { workspace } = (await created.json()) as { workspace: { id: string } };

    // no events yet: empty page with a cursor
    const empty = await call(router, env, `/api/v2/workspaces/${workspace.id}/events`, {}, cookie);
    expect(empty.status).toBe(200);
    const emptyBody = (await empty.json()) as { events: unknown[]; cursor: number };
    expect(emptyBody.events).toEqual([]);

    // produce real events through the store's emission path
    const agent = await store.createAgent(workspace.id, { name: "feeder", platform: "openai" });
    await store.createTask({ workspaceId: workspace.id, title: "feed me", brief: "b", createdBy: agent.agent.id });

    const page = await call(router, env, `/api/v2/workspaces/${workspace.id}/events`, {}, cookie);
    const body = (await page.json()) as { events: { seq: number; type: string; actorName: string | null }[]; cursor: number };
    expect(body.events.length).toBeGreaterThan(0);
    const seqs = body.events.map((e) => e.seq);
    expect([...seqs].sort((a, b) => a - b)).toEqual(seqs);
    expect(body.events.some((e) => e.type === "task.created")).toBe(true);

    // incremental: afterSeq returns strictly newer events
    const last = seqs[seqs.length - 1]!;
    const incremental = await call(router, env, `/api/v2/workspaces/${workspace.id}/events?afterSeq=${last}`, {}, cookie);
    const incBody = (await incremental.json()) as { events: { seq: number }[] };
    expect(incBody.events.every((e) => e.seq > last)).toBe(true);

    // a foreign owner sees nothing because membership is required
    const { cookie: otherCookie } = await signIn(router, env, "other-owner");
    const foreign = await call(router, env, `/api/v2/workspaces/${workspace.id}/events`, {}, otherCookie);
    expect(foreign.status).toBe(404);
  });
});
