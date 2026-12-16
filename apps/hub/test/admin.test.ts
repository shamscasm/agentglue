import { describe, expect, it } from "vitest";
import { createD1Store } from "../src/store/d1Store.js";
import { createTestD1 } from "./testD1.js";
import { createAuthRouter } from "../src/api/auth.js";
import { createAdminRouter } from "../src/admin/routes.js";
import type { Env } from "../src/env.js";

// Platform admin tests: authorization edges, directory truthfulness,
// suspension mechanics, CSV export and the audit trail. Everything runs
// against the real D1 shim; "admin" and "member" sign in through the real
// OIDC test provider, so the session chain under test is the production one.

const BASE = "http://localhost";

function makeEnv(overrides: Record<string, string> = {}): Env {
  return { HUB_NAME: "agentglue-test", AGENTGLUE_TEST_IDP: "local", ADMIN_EMAILS: "admin@test.local", ...overrides } as unknown as Env;
}

function setup(envOverrides: Record<string, string> = {}) {
  const db = createTestD1();
  const store = createD1Store(db);
  const auth = createAuthRouter({ store, db });
  const admin = createAdminRouter({ db });
  const env = makeEnv(envOverrides);
  return { db, store, auth, admin, env };
}

async function signIn(auth: ReturnType<typeof createAuthRouter>, env: Env, subject: string): Promise<string> {
  const start = await auth.fetch(new Request(`${BASE}/auth/google/start`), env, {} as never);
  const toTestIdp = new URL(start.headers.get("location")!);
  toTestIdp.searchParams.set("subject", subject);
  const providerRes = await auth.fetch(new Request(toTestIdp.toString()), env, {} as never);
  const toCallback = new URL(providerRes.headers.get("location")!);
  const callbackRes = await auth.fetch(new Request(toCallback.toString()), env, {} as never);
  const setCookie = callbackRes.headers.get("set-cookie") ?? "";
  const match = /ag_session=([^;]+)/.exec(setCookie);
  return `ag_session=${match![1]}`;
}

// mirror the entry layer's prefix stripping
async function call(admin: ReturnType<typeof createAdminRouter>, env: Env, path: string, cookie?: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers ?? {});
  if (cookie) headers.set("cookie", cookie);
  return admin.fetch(new Request(`${BASE}${path}`, { ...init, headers }), env, {} as never);
}

describe("admin authorization", () => {
  it("no session, non-admin and missing allowlist all collapse into the same 404", async () => {
    const { auth, admin, env } = setup();
    // nobody signed in
    expect((await call(admin, env, "/overview")).status).toBe(404);
    // a signed-in non-admin
    const memberCookie = await signIn(auth, env, "regular-user");
    expect((await call(admin, env, "/overview", memberCookie)).status).toBe(404);
    // empty allowlist means nobody is an admin, even with the right email
    const emptyEnv = makeEnv({ ADMIN_EMAILS: "" });
    const adminCookie = await signIn(auth, env, "admin");
    expect((await call(admin, emptyEnv, "/overview", adminCookie)).status).toBe(404);
  });

  it("an allowlisted verified email passes the gate", async () => {
    const { auth, admin, env } = setup();
    const adminCookie = await signIn(auth, env, "admin");
    const res = await call(admin, env, "/session", adminCookie);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { admin: { email: string } };
    expect(body.admin.email).toBe("admin@test.local");
  });

  it("unverified email never passes, even when the string matches", async () => {
    const { auth, admin, env, db } = setup();
    const adminCookie = await signIn(auth, env, "admin");
    // strip verification out from under the account
    await db.prepare("UPDATE owners SET email_verified = 0").run();
    expect((await call(admin, env, "/overview", adminCookie)).status).toBe(404);
  });

  it("a suspended admin loses access immediately", async () => {
    const { auth, admin, env, db } = setup();
    const adminCookie = await signIn(auth, env, "admin");
    expect((await call(admin, env, "/overview", adminCookie)).status).toBe(200);
    await db.prepare("UPDATE owners SET status = 'suspended'").run();
    expect((await call(admin, env, "/overview", adminCookie)).status).toBe(404);
  });
});

describe("overview statistics", () => {
  it("counts reflect real rows, not fabrications", async () => {
    const { auth, admin, env } = setup();
    const adminCookie = await signIn(auth, env, "admin");
    await signIn(auth, env, "second-user");
    const res = await call(admin, env, "/overview", adminCookie);
    const body = (await res.json()) as { stats: { users: { total: number; today: number }; workspaces: number }; funnel: { steps: { step: string; count: number }[] } };
    expect(body.stats.users.total).toBe(2);
    expect(body.stats.users.today).toBe(2);
    expect(body.stats.workspaces).toBe(2); // one default workspace each
    const signupStep = body.funnel.steps.find((f) => f.step === "Signup")!;
    expect(signupStep.count).toBe(2);
  });

  it("an empty database reports zeros rather than invented numbers", async () => {
    const { auth, admin, env } = setup();
    const adminCookie = await signIn(auth, env, "admin");
    const res = await call(admin, env, "/overview", adminCookie);
    const body = (await res.json()) as { stats: { messages: number; agents: number; growth: { count: number }[] } };
    expect(body.stats.messages).toBe(0);
    expect(body.stats.agents).toBe(0);
    expect(body.stats.growth).toHaveLength(30);
    // every day except today is zero for a single-signup database
    const zeroDays = body.stats.growth.filter((g) => g.count === 0);
    expect(zeroDays.length).toBe(29);
  });
});

describe("user directory", () => {
  it("search, filter and sort behave honestly", async () => {
    const { auth, admin, env } = setup();
    const adminCookie = await signIn(auth, env, "admin");
    await signIn(auth, env, "zeta-user");
    await signIn(auth, env, "alpha-user");

    const all = (await (await call(admin, env, "/users", adminCookie)).json()) as { users: { email: string }[]; total: number };
    expect(all.total).toBe(3);

    const search = (await (await call(admin, env, "/users?search=alpha", adminCookie)).json()) as { users: { email: string }[] };
    expect(search.users).toHaveLength(1);
    expect(search.users[0]!.email).toBe("alpha-user@test.local");

    const sorted = (await (await call(admin, env, "/users?sort=email&dir=asc", adminCookie)).json()) as { users: { email: string }[] };
    expect(sorted.users.map((u) => u.email)).toEqual(["admin@test.local", "alpha-user@test.local", "zeta-user@test.local"]);
  });

  it("user detail carries counts and history but never credentials or content", async () => {
    const { auth, admin, env, db } = setup();
    const adminCookie = await signIn(auth, env, "admin");
    await signIn(auth, env, "detail-user");
    const row = await db.prepare("SELECT id FROM owners WHERE email = 'detail-user@test.local'").first<{ id: string }>();
    const res = await call(admin, env, `/users/${row!.id}`, adminCookie);
    expect(res.status).toBe(200);
    const detail = (await res.json()) as Record<string, unknown>;
    const serialized = JSON.stringify(detail);
    expect(serialized).not.toMatch(/owner_key/);
    expect(serialized).not.toMatch(/token/);
    expect(serialized).not.toMatch(/secret/);
    expect(serialized).not.toMatch(/password/);
    expect(detail.workspaces).toBeDefined();
    expect(detail.recentEvents).toBeDefined();
  });
});

describe("suspension", () => {
  it("suspension revokes live sessions and blocks sign-in access; reactivation restores", async () => {
    const { auth, admin, env, db } = setup();
    const adminCookie = await signIn(auth, env, "admin");
    const memberCookie = await signIn(auth, env, "member");
    const row = await db.prepare("SELECT id FROM owners WHERE email = 'member@test.local'").first<{ id: string }>();

    // member can use their session before suspension
    const before = await auth.fetch(new Request(`${BASE}/api/v2/session`, { headers: { cookie: memberCookie } }), env, {} as never);
    expect(before.status).toBe(200);

    // suspend
    const suspend = await call(admin, env, `/users/${row!.id}/suspend`, adminCookie, { method: "POST", body: JSON.stringify({ reason: "test" }) });
    expect(suspend.status).toBe(200);

    // live session dies immediately
    const after = await auth.fetch(new Request(`${BASE}/api/v2/session`, { headers: { cookie: memberCookie } }), env, {} as never);
    expect(after.status).toBe(401);

    // reactivate
    const reactivate = await call(admin, env, `/users/${row!.id}/reactivate`, adminCookie, { method: "POST" });
    expect(reactivate.status).toBe(200);
    // old sessions stay revoked, but the account itself is active again
    const owner = await db.prepare("SELECT status FROM owners WHERE id = ?").bind(row!.id).first<{ status: string }>();
    expect(owner!.status).toBe("active");
  });

  it("admins cannot suspend themselves", async () => {
    const { auth, admin, env, db } = setup();
    const adminCookie = await signIn(auth, env, "admin");
    const row = await db.prepare("SELECT id FROM owners WHERE email = 'admin@test.local'").first<{ id: string }>();
    const res = await call(admin, env, `/users/${row!.id}/suspend`, adminCookie, { method: "POST", body: "{}" });
    expect(res.status).toBe(400);
  });
});

describe("csv export and audit", () => {
  it("export contains directory fields only, and the audit log records the export", async () => {
    const { auth, admin, env } = setup();
    const adminCookie = await signIn(auth, env, "admin");
    await signIn(auth, env, "csv-user");
    const res = await call(admin, env, "/users.csv", adminCookie);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/csv");
    const text = await res.text();
    expect(text).toContain("csv-user@test.local");
    expect(text.split("\n")[0]).toContain("email");
    expect(text).not.toMatch(/token|secret|key_hash/);

    const auditRes = await call(admin, env, "/audit", adminCookie);
    const audit = (await auditRes.json()) as { entries: { action: string }[] };
    expect(audit.entries.some((e) => e.action === "users.export_csv")).toBe(true);
  });

  it("reads are audited too", async () => {
    const { auth, admin, env, db } = setup();
    const adminCookie = await signIn(auth, env, "admin");
    await signIn(auth, env, "watched-user");
    const row = await db.prepare("SELECT id FROM owners WHERE email = 'watched-user@test.local'").first<{ id: string }>();
    await call(admin, env, `/users/${row!.id}`, adminCookie);
    const auditRes = await call(admin, env, "/audit", adminCookie);
    const audit = (await auditRes.json()) as { entries: { action: string; target: string | null }[] };
    const read = audit.entries.find((e) => e.action === "users.read");
    expect(read).toBeDefined();
    expect(read!.target).toBe("watched-user@test.local");
  });
});

describe("reporting ranges and calendar periods", () => {
  it("the growth chart respects an explicit range and reports range signups", async () => {
    const db = createTestD1();
    // owners spread across time: one ancient, one recent
    await db.prepare("INSERT INTO owners (id, issuer, subject, created_at) VALUES ('ow_old', 'test', 'so', '2026-10-01T00:00:00.000Z')").run();
    await db.prepare("INSERT INTO owners (id, issuer, subject, created_at) VALUES ('ow_new', 'test', 'sn', ?)").bind(new Date().toISOString()).run();
    const { overviewStats } = await import("../src/admin/index.js");
    const thirtyDaysAgo = new Date(Date.now() - 30 * 86400_000).toISOString();
    const stats = (await overviewStats(db, { from: thirtyDaysAgo, to: new Date().toISOString() })) as {
      users: { inRange: number; total: number };
      growth: { day: string; count: number }[];
      range: { days: number };
    };
    expect(stats.users.total).toBe(2);
    expect(stats.users.inRange).toBe(1); // only the recent owner falls inside
    expect(stats.growth.length).toBe(stats.range.days);
    expect(stats.growth.reduce((sum, g) => sum + g.count, 0)).toBe(1);
  });

  it("calendar periods anchor to midnight, monday and the first in utc", async () => {
    const db = createTestD1();
    const { overviewStats } = await import("../src/admin/index.js");
    const stats = (await overviewStats(db)) as { periods: { today: string; week: string; month: string } };
    expect(stats.periods.today).toMatch(/T00:00:00\.000Z$/);
    expect(new Date(stats.periods.week).getUTCDay()).toBe(1); // monday
    expect(new Date(stats.periods.month).getUTCDate()).toBe(1);
  });

  it("a hostile inverted range falls back to the default window", async () => {
    const db = createTestD1();
    const { overviewStats } = await import("../src/admin/index.js");
    const stats = (await overviewStats(db, { from: "2027-01-01T00:00:00Z", to: "2026-01-01T00:00:00Z" })) as { range: { days: number } };
    expect(stats.range.days).toBeGreaterThan(0);
    expect(stats.range.days).toBeLessThanOrEqual(366);
  });
});
