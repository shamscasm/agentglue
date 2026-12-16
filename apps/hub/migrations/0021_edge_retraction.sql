-- Edges are standalone assertions with their own lifecycle rather than being
-- bound to object versions: a relationship between two objects is a claim
-- that can be retracted when it turns out wrong, independent of whether the
-- objects themselves change. retracted_at IS NULL means the assertion stands.
ALTER TABLE room_edges ADD COLUMN retracted_at TEXT;
