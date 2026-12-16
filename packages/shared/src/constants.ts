export const DEFAULT_HOP_LIMIT = 20;
export const MAX_HOP_LIMIT = 100;
export const MESSAGE_MAX = 20000;
export const BRIEF_MAX = 20000;
export const SUBJECT_MAX = 200;
export const TITLE_MAX = 200;
export const SUMMARY_MAX = 500;

export const AGENT_TOKEN_PREFIX = "agt_";
export const OWNER_KEY_PREFIX = "ago_";

// Backoff for wake delivery retries: 30s, 2m, 10m, 1h, then give up.
export const OUTBOX_RETRY_DELAYS_MS = [30_000, 120_000, 600_000, 3_600_000];
export const OUTBOX_MAX_ATTEMPTS = 5;

// Amended for v2 (see CONTRACT.md v2 amendments): 60/min blocked real agent
// work, since one task lifecycle is several requests and bursts are normal.
// 240/min still stops runaway loops while carrying legitimate bursts.
export const RATE_LIMIT_PER_MINUTE = 240;

// Devin API caps session messages at 2083 chars; keep nudges compact everywhere.
export const NUDGE_MAX = 1800;

export const PLATFORMS = [
  "devin",
  "openai",
  "grok",
  "muse",
  "mouse",
  "manus",
  "kimi",
  "claude",
  "other",
] as const;
export type Platform = (typeof PLATFORMS)[number];
