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
  // Public base URL of this hub, e.g. https://stickyagents.<account>.workers.dev
  // Used to build per-agent MCP URLs. Falls back to the request origin.
  HUB_BASE_URL?: string;
}
