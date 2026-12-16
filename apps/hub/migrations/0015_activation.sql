-- Activation evidence. Delivery means the transport accepted the event;
-- activation means the agent was then observed acting, unprompted, inside
-- the correlation window. The two are different claims and the product has
-- been careful never to assert the second without the first. These columns
-- record the correlation when it is observed, so reachability upgrades are
-- evidence-backed rather than configuration-backed.
ALTER TABLE delivery_jobs ADD COLUMN activated_at TEXT;
ALTER TABLE event_deliveries ADD COLUMN activated_at TEXT;
