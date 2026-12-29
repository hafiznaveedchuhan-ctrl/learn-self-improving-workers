-- Step 9: an accepted triage is data that a program can read. Run after 002, as the migration owner.
BEGIN;
SET LOCAL search_path=portal,pg_catalog;
-- The triage in the form of shared/src/triage-result.ts. A run counts as accepted only with one.
ALTER TABLE runs ADD COLUMN result jsonb,
 ADD CONSTRAINT accepted_has_result CHECK(accepted IS NOT TRUE OR result IS NOT NULL),
 ADD CONSTRAINT refused_has_none CHECK(accepted IS TRUE OR result IS NULL);
GRANT UPDATE(result) ON runs TO portal_runtime;
COMMIT;
