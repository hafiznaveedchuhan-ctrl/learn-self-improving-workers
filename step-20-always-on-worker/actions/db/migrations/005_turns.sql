-- Step 20: whose turn it is on each case. Run after 004, as the migration owner.
-- The portal's CaseLease gives a case to one run at a time. It writes each turn here, because the check must stand in
-- the transaction that acts: a run that lost its lease may not know it yet.
BEGIN;
SET LOCAL search_path=actions,pg_catalog;
CREATE TABLE case_turns(
 org_id text NOT NULL DEFAULT current_setting('app.tenant_id'), document text NOT NULL,
 -- Grows with every turn of this document. The highest one is the turn now.
 fence bigint NOT NULL CHECK(fence>0),
 run text NOT NULL, until timestamptz NOT NULL, closed boolean NOT NULL DEFAULT false,
 PRIMARY KEY(org_id,document,fence));
CREATE INDEX turns_of_a_run ON case_turns(org_id,run);
ALTER TABLE case_turns ENABLE ROW LEVEL SECURITY;
ALTER TABLE case_turns FORCE ROW LEVEL SECURITY;
CREATE POLICY company ON case_turns USING(org_id=current_setting('app.tenant_id',true)) WITH CHECK(org_id=current_setting('app.tenant_id',true));
-- A turn never moves to another run, and no turn is deleted.
GRANT SELECT,INSERT,UPDATE(until,closed) ON case_turns TO actions_runtime;
-- A person of the company told the worker something about a document. The dream reads it as a person's word.
ALTER TABLE case_events DROP CONSTRAINT case_events_step_check,
 ADD CONSTRAINT case_events_step_check CHECK(step IN ('received','matched','held','asked','approved','rejected','approval_void','refused','acted','confirmed','answered'));
COMMIT;
