-- Step 22: Stockroom's hold on one company in the case record. Run after 006, as the migration owner.
-- paused: an operator of Stockroom stopped the worker for this company. resumed: they let it go on.
BEGIN;
SET LOCAL search_path=actions,pg_catalog;
ALTER TABLE case_events DROP CONSTRAINT case_events_step_check,
 ADD CONSTRAINT case_events_step_check CHECK(step IN ('received','matched','held','asked','approved','rejected','approval_void','refused','acted','confirmed','answered','opened','reviewed','paused','resumed'));
-- The service levels ask for the verdicts of the last days.
CREATE INDEX verdicts_by_time ON case_events(org_id,at) WHERE step IN ('matched','held');
COMMIT;
