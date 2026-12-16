// Analytics data retention. Events are append-only counters, but append-only
// cannot mean keep-forever: the privacy posture requires a deletion policy,
// not just minimization. The window is configurable through the
// ANALYTICS_RETENTION_DAYS environment variable and defaults to one year.
// Deletion runs from the cron tick; the count it removes is itself auditable.

export function retentionDays(env: { ANALYTICS_RETENTION_DAYS?: string }): number {
  const parsed = Number(env.ANALYTICS_RETENTION_DAYS ?? "");
  if (!Number.isFinite(parsed) || parsed < 1) return 365;
  // an upper bound of ten years keeps a typo from disabling the policy
  return Math.min(Math.floor(parsed), 3650);
}

export async function purgeAnalytics(db: D1Database, env: { ANALYTICS_RETENTION_DAYS?: string }, now = new Date()): Promise<number> {
  const days = retentionDays(env);
  const cutoff = new Date(now.getTime() - days * 86400_000).toISOString();
  const result = await db.prepare("DELETE FROM analytics_events WHERE created_at < ?").bind(cutoff).run();
  return result.meta.changes ?? 0;
}
