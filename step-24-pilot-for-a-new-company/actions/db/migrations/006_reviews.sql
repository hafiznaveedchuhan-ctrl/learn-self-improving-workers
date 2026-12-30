-- Step 21: the review desk in the case record. Run after 005, as the migration owner.
-- opened: a reviewer of Stockroom looked at the case. reviewed: what they found.
BEGIN;
SET LOCAL search_path=actions,pg_catalog;
ALTER TABLE case_events DROP CONSTRAINT case_events_step_check,
 ADD CONSTRAINT case_events_step_check CHECK(step IN ('received','matched','held','asked','approved','rejected','approval_void','refused','acted','confirmed','answered','opened','reviewed'));
-- What accounting has confirmed since the last sample.
CREATE INDEX confirmed_outbox ON outbox(org_id,confirmed_at) WHERE confirmed_at IS NOT NULL;
COMMIT;
