-- MCP Events (the OpenAI/ChatGPT wake path): subscriptions and deliveries.
-- A subscription belongs to the agent whose MCP endpoint carried the
-- events/subscribe call, so events are naturally scoped per bot.

CREATE TABLE event_subscriptions (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  event_name TEXT NOT NULL,
  arguments_json TEXT NOT NULL DEFAULT '{}',
  callback_url TEXT NOT NULL,
  secret TEXT NOT NULL,
  refresh_before TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX idx_event_subscriptions_agent ON event_subscriptions(agent_id);

CREATE TABLE event_deliveries (
  id TEXT PRIMARY KEY,
  subscription_id TEXT NOT NULL REFERENCES event_subscriptions(id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL,
  event_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'delivered', 'failed')) DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  next_retry_at TEXT NOT NULL,
  last_error TEXT,
  created_at TEXT NOT NULL,
  delivered_at TEXT
);

CREATE INDEX idx_event_deliveries_due ON event_deliveries(status, next_retry_at);
