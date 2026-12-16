-- workerd miscounts meta.changes when a trigger fires: the count comes from
-- the trigger's innermost statements instead of the outer UPDATE, so token
-- rotation looked like zero rows changed and the rotate endpoint answered
-- 404 for agents that plainly exist. node sqlite (the test shim) counts
-- correctly, which is exactly why the unit tests passed while the real
-- workerd path was broken. The install-clearing logic moves into
-- rotateAgentToken, the single code path that ever rewrites token_hash.
DROP TRIGGER IF EXISTS clear_install_after_rotation;
