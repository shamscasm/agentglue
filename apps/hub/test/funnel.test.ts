import { describe, expect, it } from "vitest";
import { createTestD1 } from "./testD1.js";
import { funnelStats } from "../src/admin/index.js";

// The funnel is cohort-based and properly ordered: counts must be monotone
// non-increasing down the chain, an owner counts only when every prior step
// exists in temporal order, and a landing visit counts toward the funnel
// only when the signup is attributed to the same visitor.

async function owner(db: ReturnType<typeof createTestD1>, id: string, createdAt: string, visitorId: string | null = null): Promise<void> {
  await db.prepare("INSERT INTO owners (id, issuer, subject, created_at, visitor_id) VALUES (?, 'test', ?, ?, ?)").bind(id, `s-${id}`, createdAt, visitorId).run();
}

async function event(db: ReturnType<typeof createTestD1>, ownerId: string | null, kind: string, at: string, meta: string | null = null, visitorId: string | null = null): Promise<void> {
  await db.prepare("INSERT INTO analytics_events (id, owner_id, workspace_id, event, visitor_id, meta_json, created_at) VALUES (?, ?, NULL, ?, ?, ?, ?)")
    .bind(`ev_${Math.random().toString(36).slice(2)}`, ownerId, kind, visitorId, meta, at).run();
}

// a clean full-chain owner: signup at 10:00 through mission by 10:20
async function fullChain(db: ReturnType<typeof createTestD1>, id: string, visitorId: string | null = null): Promise<void> {
  await owner(db, id, "2026-12-15T10:00:00.000Z", visitorId);
  await event(db, id, "signup", "2026-12-15T10:00:00.000Z");
  await event(db, id, "agent_connected", "2026-12-15T10:01:00.000Z", '{"ordinal":1}');
  await event(db, id, "agent_connected", "2026-12-15T10:02:00.000Z", '{"ordinal":2}');
  await event(db, id, "first_a2a", "2026-12-15T10:03:00.000Z");
  await event(db, id, "mission_completed", "2026-12-15T10:04:00.000Z");
}

function stepCount(funnel: Awaited<ReturnType<typeof funnelStats>>, step: string): number {
  return funnel.steps.find((s) => s.step === step)!.count;
}

describe("cohort funnel", () => {
  it("a full-chain owner counts at every step", async () => {
    const db = createTestD1();
    await fullChain(db, "ow_1");
    const funnel = await funnelStats(db);
    expect(stepCount(funnel, "Signup")).toBe(1);
    expect(stepCount(funnel, "First agent connected")).toBe(1);
    expect(stepCount(funnel, "Second agent connected")).toBe(1);
    expect(stepCount(funnel, "First agent-to-agent communication")).toBe(1);
    expect(stepCount(funnel, "First completed mission")).toBe(1);
  });

  it("counts are monotone: a mission without a second agent does not count", async () => {
    const db = createTestD1();
    await owner(db, "ow_1", "2026-12-15T10:00:00.000Z");
    await event(db, "ow_1", "signup", "2026-12-15T10:00:00.000Z");
    await event(db, "ow_1", "agent_connected", "2026-12-15T10:01:00.000Z", '{"ordinal":1}');
    // anomaly: a mission completion somehow recorded without a second agent
    await event(db, "ow_1", "mission_completed", "2026-12-15T10:04:00.000Z");
    const funnel = await funnelStats(db);
    expect(stepCount(funnel, "First agent connected")).toBe(1);
    expect(stepCount(funnel, "Second agent connected")).toBe(0);
    expect(stepCount(funnel, "First completed mission")).toBe(0);
  });

  it("out-of-order events break the chain: steps after the inversion do not count", async () => {
    const db = createTestD1();
    await owner(db, "ow_1", "2026-12-15T10:00:00.000Z");
    await event(db, "ow_1", "signup", "2026-12-15T10:00:00.000Z");
    // second agent recorded BEFORE the first: the chain must not count either
    await event(db, "ow_1", "agent_connected", "2026-12-15T10:05:00.000Z", '{"ordinal":1}');
    await event(db, "ow_1", "agent_connected", "2026-12-15T10:01:00.000Z", '{"ordinal":2}');
    await event(db, "ow_1", "first_a2a", "2026-12-15T10:06:00.000Z");
    const funnel = await funnelStats(db);
    expect(stepCount(funnel, "First agent connected")).toBe(1);
    expect(stepCount(funnel, "Second agent connected")).toBe(0);
    expect(stepCount(funnel, "First agent-to-agent communication")).toBe(0);
  });

  it("a landing visit counts only when attributed to the signup visitor", async () => {
    const db = createTestD1();
    await fullChain(db, "ow_linked", "vis_abc");
    await fullChain(db, "ow_stray", null);
    // the linked visitor beaconed before signup; a stranger visited too
    await event(db, null, "landing_visit", "2026-12-15T09:00:00.000Z", null, "vis_abc");
    await event(db, null, "landing_visit", "2026-12-15T09:30:00.000Z", null, "vis_stranger");
    const funnel = await funnelStats(db);
    expect(stepCount(funnel, "Landing page visit")).toBe(1);
    expect(funnel.visitors.total).toBe(2);
    expect(funnel.visitors.linked).toBe(1);
  });

  it("a visit after signup does not count as funnel entry", async () => {
    const db = createTestD1();
    await fullChain(db, "ow_late", "vis_late");
    await event(db, null, "landing_visit", "2026-12-15T11:00:00.000Z", null, "vis_late");
    const funnel = await funnelStats(db);
    expect(stepCount(funnel, "Landing page visit")).toBe(0);
    // but the signup itself still counts: direct signups are not punished
    expect(stepCount(funnel, "Signup")).toBe(1);
  });

  it("an empty database reports zeros everywhere", async () => {
    const db = createTestD1();
    const funnel = await funnelStats(db);
    for (const s of funnel.steps) expect(s.count).toBe(0);
    expect(funnel.visitors).toEqual({ total: 0, linked: 0 });
  });
});
