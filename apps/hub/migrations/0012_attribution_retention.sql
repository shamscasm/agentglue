-- Visitor-to-account attribution and analytics retention.
-- visitor_id links a browser's anonymous landing beacon to the owner account
-- created through it, so the conversion funnel follows one consistent entity
-- from first visit onwards.

ALTER TABLE owners ADD COLUMN visitor_id TEXT;
ALTER TABLE oidc_states ADD COLUMN visitor_id TEXT;

CREATE INDEX idx_analytics_visitor ON analytics_events(visitor_id);
CREATE INDEX idx_analytics_event_created ON analytics_events(event, created_at);
