import { describe, expect, it } from "vitest";
import { createTestD1 } from "./testD1.js";
import { purgeAnalytics, retentionDays } from "../src/auth/retention.js";

// Retention purge: events older than the configured window are deleted,
// newer events survive, and the configuration is defensive against typos.

async function insertEvent(db: ReturnType<typeof createTestD1>, id: string, at: string): Promise<void> {
  await db.prepare("INSERT INTO analytics_events (id, owner_id, workspace_id, event, visitor_id, meta_json, created_at) VALUES (?, NULL, NULL, 'login', NULL, NULL, ?)").bind(id, at).run();
}

async function countEvents(db: ReturnType<typeof createTestD1>): Promise<number> {
  const row = await db.prepare("SELECT COUNT(*) as n FROM analytics_events").first<{ n: number }>();
  return row!.n;
}

describe("analytics retention", () => {
  it("events older than the window are deleted, newer ones survive", async () => {
    const db = createTestD1();
    const now = new Date("2026-12-15T12:00:00.000Z");
    await insertEvent(db, "old", "2025-12-01T00:00:00.000Z");
    await insertEvent(db, "recent", "2026-12-01T00:00:00.000Z");
    const purged = await purgeAnalytics(db, {}, now);
    expect(purged).toBe(1);
    expect(await countEvents(db)).toBe(1);
    const surviving = await db.prepare("SELECT id FROM analytics_events").first<{ id: string }>();
    expect(surviving!.id).toBe("recent");
  });

  it("the retention window is configurable", async () => {
    const db = createTestD1();
    const now = new Date("2026-12-15T12:00:00.000Z");
    await insertEvent(db, "e1", "2026-12-10T00:00:00.000Z");
    const purged = await purgeAnalytics(db, { ANALYTICS_RETENTION_DAYS: "3" }, now);
    expect(purged).toBe(1);
  });

  it("invalid configuration falls back to a year instead of disabling the policy", () => {
    expect(retentionDays({})).toBe(365);
    expect(retentionDays({ ANALYTICS_RETENTION_DAYS: "banana" })).toBe(365);
    expect(retentionDays({ ANALYTICS_RETENTION_DAYS: "0" })).toBe(365);
    expect(retentionDays({ ANALYTICS_RETENTION_DAYS: "-50" })).toBe(365);
    expect(retentionDays({ ANALYTICS_RETENTION_DAYS: "30" })).toBe(30);
    expect(retentionDays({ ANALYTICS_RETENTION_DAYS: "99999" })).toBe(3650);
  });

  it("an empty table purges nothing and reports zero", async () => {
    const db = createTestD1();
    expect(await purgeAnalytics(db, {})).toBe(0);
  });
});
