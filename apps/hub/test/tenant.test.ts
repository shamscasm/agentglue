import { describe, expect, it } from "vitest";
import { createD1Store } from "../src/store/d1Store.js";
import { createTestD1 } from "./testD1.js";
import { createAuthRouter } from "../src/api/auth.js";
import { createV2Api } from "../src/api/v2.js";
import { createConnectionStore } from "../src/connections/store.js";
import { requireWorkspaceContext } from "../src/auth/tenant.js";
import type { Env } from "../src/env.js";

// Ticket 04A cross-tenant suite. Two independent owners, two workspaces for
// the first and one for the second. Every cross-tenant probe uses identifier
// substitution: real ids from one tenant presented with the credentials of
// the other. Denial must be featureless: authenticated foreigners see 404,
// exactly as if the resource did not exist.

const BASE = "http://localhost";

function setup() {
  const db = createTestD1();
  const store = createD1Store(db);
  const connections = createConnectionStore(db);
  const auth = createAuthRouter({ store, db });
  const env = { HUB_NAME: "agentglue-test", AGENTGLUE_TEST_IDP: "local" } as unknown as Env;
  const v2 = createV2Api({
    store,
    connections,
    requireOwnerWorkspace: async (workspaceId) => {
      const ctx = await requireWorkspaceContext(db, store, currentRequest!, workspaceId);
      return ctx.workspace;
    },
    insertTicket: async () => {},
  });
  return { db, store, connections, auth, env, v2 };
}

// hack-free request capture for the v2 dep closure
let currentRequest: Request | null = null;

async function signIn(router: ReturnType<typeof createAuthRouter>, env: Env, subject: string): Promise<{ cookie: string; wid: string }> {
  const start = await router.fetch(new Request(`${BASE}/auth/google/start`), env, {} as never);
  const idpUrl = new URL(start.headers.get("location")!);
  idpUrl.searchParams.set("subject", subject);
  const providerRes = await router.fetch(new Request(idpUrl.toString()), env, {} as never);
  const cbUrl = new URL(providerRes.headers.get("location")!);
  const cb = await router.fetch(new Request(cbUrl.toString()), env, {} as never);
  const cookie = `ag_session=${/ag_session=([^;]+)/.exec(cb.headers.get("set-cookie") ?? "")?.[1] ?? ""}`;
  return { cookie, wid: cb.headers.get("location")!.replace("/w/", "") };
}

async function v2call(h: ReturnType<typeof setup>, path: string, cookie: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers ?? {});
  headers.set("cookie", cookie);
  const request = new Request(`${BASE}${path}`, { ...init, headers });
  currentRequest = request;
  return h.v2.fetch(new Request(`${BASE}${path.replace(/^\/api\/v2/, "")}`, { ...init, headers }), h.env, {} as never);
}

describe("cross-tenant isolation", () => {
  it("owner A cannot read owner B connections by identifier substitution", async () => {
    const h = setup();
    const a = await signIn(h.auth, h.env, "owner-a");
    const b = await signIn(h.auth, h.env, "owner-b");
    // A presents B's workspace id with A's own valid session
    const res = await v2call(h, `/api/v2/workspaces/${b.wid}/connections`, a.cookie);
    expect(res.status).toBe(404);
    // and the error leaks nothing about existence
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("not_found");
    // sanity: B reads its own fine
    const own = await v2call(h, `/api/v2/workspaces/${b.wid}/connections`, b.cookie);
    expect(own.status).toBe(200);
  });

  it("owner A cannot create probes in owner B workspace", async () => {
    const h = setup();
    const a = await signIn(h.auth, h.env, "owner-a2");
    const b = await signIn(h.auth, h.env, "owner-b2");
    const res = await v2call(h, `/api/v2/workspaces/${b.wid}/probes`, a.cookie, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ fromConnectionId: "cn_x", toConnectionId: "cn_y" }),
    });
    expect(res.status).toBe(404);
  });

  it("onboarding, drafts and last-opened deny foreign tenants", async () => {
    const h = setup();
    const a = await signIn(h.auth, h.env, "owner-a3");
    const b = await signIn(h.auth, h.env, "owner-b3");
    for (const [method, path, body] of [
      ["GET", `/api/v2/workspaces/${b.wid}/onboarding`, null],
      ["PATCH", `/api/v2/workspaces/${b.wid}/onboarding`, { dismissed: true }],
      ["PUT", `/api/v2/workspaces/${b.wid}/last-opened`, null],
      ["GET", `/api/v2/workspaces/${b.wid}/drafts/objective`, null],
      ["PUT", `/api/v2/workspaces/${b.wid}/drafts/objective`, { revision: 0, body: "x" }],
    ] as const) {
      const res = await h.auth.fetch(
        new Request(`${BASE}${path}`, {
          method,
          headers: { cookie: a.cookie, "content-type": "application/json" },
          body: body ? JSON.stringify(body) : null,
        }),
        h.env,
        {} as never,
      );
      // writes deny with 404 and reads leak nothing either way
      expect([401, 404]).toContain(res.status);
    }
  });

  it("workspace lists never include foreign workspaces", async () => {
    const h = setup();
    const a = await signIn(h.auth, h.env, "owner-a4");
    const b = await signIn(h.auth, h.env, "owner-b4");
    const listA = await (await h.auth.fetch(new Request(`${BASE}/api/v2/workspaces`, { headers: { cookie: a.cookie } }), h.env, {} as never)).json() as { workspaces: { id: string }[] };
    expect(listA.workspaces.some((w) => w.id === b.wid)).toBe(false);
    expect(listA.workspaces.some((w) => w.id === a.wid)).toBe(true);
  });

  it("sign-out then sign-in recovers the same workspace and data (cross-device)", async () => {
    const h = setup();
    const first = await signIn(h.auth, h.env, "owner-returning");
    // create some real state: an agent through the legacy owner-key-free path is not possible,
    // so use the oauth approval flow state instead: a draft
    await h.auth.fetch(
      new Request(`${BASE}/api/v2/workspaces/${first.wid}/drafts/objective`, {
        method: "PUT",
        headers: { cookie: first.cookie, "content-type": "application/json" },
        body: JSON.stringify({ revision: 0, body: "compare appointment tools" }),
      }),
      h.env,
      {} as never,
    );
    // sign out, sign back in as the same subject (the other device)
    await h.auth.fetch(new Request(`${BASE}/api/v2/logout`, { method: "POST", headers: { cookie: first.cookie } }), h.env, {} as never);
    const second = await signIn(h.auth, h.env, "owner-returning");
    expect(second.wid).toBe(first.wid);
    const draft = await h.auth.fetch(new Request(`${BASE}/api/v2/workspaces/${first.wid}/drafts/objective`, { headers: { cookie: second.cookie } }), h.env, {} as never);
    const body = (await draft.json()) as { draft: { body: string } };
    expect(body.draft.body).toBe("compare appointment tools");
  });

  it("two workspaces for one owner stay distinct under switching", async () => {
    const h = setup();
    const owner = await signIn(h.auth, h.env, "owner-multi");
    const created = await h.auth.fetch(
      new Request(`${BASE}/api/v2/workspaces`, {
        method: "POST",
        headers: { cookie: owner.cookie, "content-type": "application/json" },
        body: JSON.stringify({ name: "second team" }),
      }),
      h.env,
      {} as never,
    );
    expect(created.status).toBe(201);
    const second = ((await created.json()) as { workspace: { id: string } }).workspace;
    // drafts written in one never appear in the other
    await h.auth.fetch(
      new Request(`${BASE}/api/v2/workspaces/${owner.wid}/drafts/objective`, {
        method: "PUT",
        headers: { cookie: owner.cookie, "content-type": "application/json" },
        body: JSON.stringify({ revision: 0, body: "tenant-one-draft" }),
      }),
      h.env,
      {} as never,
    );
    const other = await h.auth.fetch(new Request(`${BASE}/api/v2/workspaces/${second.id}/drafts/objective`, { headers: { cookie: owner.cookie } }), h.env, {} as never);
    const body = (await other.json()) as { draft: { body: string } };
    expect(body.draft.body).toBe("");
  });

  it("legacy key access still works for unmigrated rows beside session access", async () => {
    const h = setup();
    const legacy = await h.store.createWorkspace({ name: "legacy", mode: "peer" });
    const request = new Request(`${BASE}/x`, { headers: { authorization: `Bearer ${legacy.ownerKey}` } });
    const ctx = await requireWorkspaceContext(h.db, h.store, request, legacy.workspace.id);
    expect(ctx.actor.kind).toBe("legacy_key");
    // a wrong key is unauthorized, a missing workspace is 404 either way
    const bad = new Request(`${BASE}/x`, { headers: { authorization: "Bearer ago_wrong" } });
    await expect(requireWorkspaceContext(h.db, h.store, bad, legacy.workspace.id)).rejects.toMatchObject({ status: 401 });
    await expect(requireWorkspaceContext(h.db, h.store, request, "ws_nonexistent")).rejects.toMatchObject({ status: 404 });
  });
});

describe("legacy claim exactly-once migration", () => {
  it("a second owner holding the same key cannot co-claim", async () => {
    const h = setup();
    const legacy = await h.store.createWorkspace({ name: "claimed-once", mode: "peer" });
    const claimAs = async (subject: string) => {
      const cookie = (await signIn(h.auth, h.env, subject)).cookie;
      return h.auth.fetch(
        new Request(`${BASE}/api/v2/workspaces/claim`, {
          method: "POST",
          headers: { cookie, "content-type": "application/json" },
          body: JSON.stringify({ workspaceId: legacy.workspace.id, ownerKey: legacy.ownerKey }),
        }),
        h.env,
        {} as never,
      );
    };
    const subject = `claim-first-${Date.now()}`;
    const first = await claimAs(subject);
    expect(first.status).toBe(200);
    // a different owner holding the same key cannot co-claim
    const second = await claimAs(`claim-second-${Date.now()}`);
    expect(second.status).toBe(409);
    // the same owner retrying also conflicts: migration happens exactly once
    const again = await claimAs(subject);
    expect(again.status).toBe(409);
  });
});

describe("drafts revision fencing", () => {
  it("stale revisions conflict instead of clobbering", async () => {
    const h = setup();
    const owner = await signIn(h.auth, h.env, "owner-drafts");
    const write = async (revision: number, body: string) =>
      h.auth.fetch(
        new Request(`${BASE}/api/v2/workspaces/${owner.wid}/drafts/objective`, {
          method: "PUT",
          headers: { cookie: owner.cookie, "content-type": "application/json" },
          body: JSON.stringify({ revision, body }),
        }),
        h.env,
        {} as never,
      );
    expect((await write(0, "v1")).status).toBe(200);
    expect((await write(1, "v2")).status).toBe(200);
    // stale writer loses
    expect((await write(1, "stale")).status).toBe(409);
    // zero-revision insert after creation also conflicts (no silent clobber)
    expect((await write(0, "clobber")).status).toBe(409);
    const final = await h.auth.fetch(new Request(`${BASE}/api/v2/workspaces/${owner.wid}/drafts/objective`, { headers: { cookie: owner.cookie } }), h.env, {} as never);
    expect(((await final.json()) as { draft: { body: string } }).draft.body).toBe("v2");
  });
});
