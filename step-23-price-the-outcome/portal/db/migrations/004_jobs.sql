-- Step 10: a run that is one session of a long job. Run after 003, as the migration owner.
BEGIN;
SET LOCAL search_path=portal,pg_catalog;
-- Which job, such as month-end-2026-12. Null for a normal triage. It is written once, with the run.
-- It names no company: the agent host adds the company of the session's vault.
ALTER TABLE runs ADD COLUMN job text CHECK(job ~ '^month-end-\d{4}-(0[1-9]|1[0-2])$');
COMMIT;
