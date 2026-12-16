// Cloudflare Worker bindings for the hub. Matches wrangler.toml.
export interface Env {
  DB: D1Database;
  WORKSPACE_FEED: DurableObjectNamespace;
  ASSETS: Fetcher;

  // secrets
  DEVIN_API_KEY?: string;
  WEBHOOK_SIGNING_SECRET?: string;

  // vars
  HUB_NAME?: string;
  // Public base URL of this hub, e.g. https://agentglue.<account>.workers.dev
  // Used to build per-agent MCP URLs. Falls back to the request origin.
  HUB_BASE_URL?: string;
  // Comma-separated verified email allowlist for platform administrators.
  // Empty means nobody is an admin, and there is no other way to become one.
  ADMIN_EMAILS?: string;
  // analytics retention window in days. defaults to 365 when unset or invalid
  ANALYTICS_RETENTION_DAYS?: string;
}
