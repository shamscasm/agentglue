-- Time and volume budgets. These are ceilings on what the hub can honestly
-- measure: wall-clock task runtime and the volume of work created per day.
-- Dollar-cost metering is deliberately absent because the hub never sees
-- provider billing data; volume is the honest proxy enforcement can act on.

ALTER TABLE workspaces ADD COLUMN max_tasks_per_day INTEGER;
ALTER TABLE workspaces ADD COLUMN max_task_runtime_hours INTEGER;

ALTER TABLE tasks ADD COLUMN runtime_escalated_at TEXT;
