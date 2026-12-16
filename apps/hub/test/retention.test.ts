import { describe, expect, it } from "vitest";
import { createTestD1 } from "./testD1.js";
import { funnelStats } from "../src/admin/index.js";

// Retention regression: a login minutes after signup is never a return,
// even when midnight falls between them. Every owner in these tests carries
// the full funnel chain, so the returning step is reachable: a count of 0
// can only come from the time comparison itself.

async function seedFullChain(db: ReturnType<typeof createTestD1>, ownerId: string, signupAt: string, chainAt = "2026-12-15T10"): Promise<void> {
  await db.prepare("INSERT INTO owners (id, issuer, subject, created_at) VALUES (?, 'test', ?, ?)").bind(ownerId, `s-${ownerId}`, signupAt).run();
  const events: [string, string, string, string | null][] = [
    [`${ownerId}-signup`, "signup", signupAt, null],
    [`${ownerId}-a1`, "agent_connected", `${chainAt}:00:00.000Z`, '{"ordinal":1}'],
    [`${ownerId}-a2`, "agent_connected", `${chainAt}:05:00.000Z`, '{"ordinal":2}'],
    [`${ownerId}-a2a`, "first_a2a", `${chainAt}:10:00.000Z`, null],
    [`${ownerId}-m`, "mission_completed", `${chainAt}:20:00.000Z`, null],
  ];
  for (const [id, event, at, meta] of events) {
    await db.prepare("INSERT INTO analytics_events (id, owner_id, workspace_id, event, visitor_id, meta_json, created_at) VALUES (?, ?, NULL, ?, NULL, ?, ?)").bind(id, ownerId, event, meta, at).run();
  }
}

function returningCount(funnel: Awaited<ReturnType<typeof funnelStats>>): number {
  return funnel.steps.find((f) => f.step === "Returning active user")!.count;
}

describe("returning-user calculation", () => {
  it("a login two minutes after signup across midnight is not a return", async () => {
    const db = createTestD1();
    // signup at 23:59, the funnel chain completes within the hour, and the
    // owner logs in again at 00:01: two minutes later, but a new calendar day.
    // every prior step is intact, so only the time comparison decides.
    await seedFullChain(db, "ow_t1", "2026-12-15T23:59:00.000Z", "2026-12-15T23");
    // the chain events above land at 23:00-23:20, BEFORE the 23:59 signup: fix
    // by moving the signup earlier in the same evening instead, so the chain
    // stays intact and only the return comparison is under test
    await db.prepare("UPDATE owners SET created_at = ? WHERE id = ?").bind("2026-12-15T22:59:00.000Z", "ow_t1").run();
    await db.prepare("UPDATE analytics_events SET created_at = ? WHERE id = ?").bind("2026-12-15T22:59:00.000Z", "ow_t1-signup").run();
    await db.prepare("INSERT INTO analytics_events (id, owner_id, workspace_id, event, visitor_id, meta_json, created_at) VALUES ('ow_t1-login', 'ow_t1', NULL, 'login', NULL, NULL, ?)").bind("2026-12-16T00:01:00.000Z").run();
    expect(returningCount(await funnelStats(db))).toBe(0);
  });

  it("a login 25 hours after signup is a return", async () => {
    const db = createTestD1();
    await seedFullChain(db, "ow_t2", "2026-12-14T10:00:00.000Z");
    await db.prepare("INSERT INTO analytics_events (id, owner_id, workspace_id, event, visitor_id, meta_json, created_at) VALUES ('ow_t2-login', 'ow_t2', NULL, 'login', NULL, NULL, ?)").bind("2026-12-15T11:00:00.000Z").run();
    expect(returningCount(await funnelStats(db))).toBe(1);
  });

  it("same-day logins are never returns regardless of how late they run", async () => {
    const db = createTestD1();
    await seedFullChain(db, "ow_t3", "2026-12-14T00:05:00.000Z");
    await db.prepare("INSERT INTO analytics_events (id, owner_id, workspace_id, event, visitor_id, meta_json, created_at) VALUES ('ow_t3-login', 'ow_t3', NULL, 'login', NULL, NULL, ?)").bind("2026-12-14T23:59:00.000Z").run();
    expect(returningCount(await funnelStats(db))).toBe(0);
  });
});
