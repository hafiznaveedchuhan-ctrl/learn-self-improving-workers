-- Step 16: a company whose payment run was cut short by a fault. Run after 008, as the migration owner.
BEGIN;
SET LOCAL search_path=portal,pg_catalog;
-- One row while the company is paused, and none otherwise. src/pauses.ts writes it in the transaction that ends the run.
CREATE TABLE pauses(
 org_id text PRIMARY KEY DEFAULT current_setting('app.tenant_id'),
 -- Each new run that starts by itself has this id and its number in its event key, so it starts once.
 id uuid NOT NULL,
 -- Whom the run that was cut short read as. The next one reads as the same.
 run_as text NOT NULL DEFAULT current_setting('app.actor'),
 why text NOT NULL,
 since timestamptz NOT NULL DEFAULT now(),
 -- The new runs that failed too.
 tries integer NOT NULL DEFAULT 0 CHECK(tries>=0),
 -- When the next one starts. Null when a manager must decide.
 next_at timestamptz);
ALTER TABLE pauses ENABLE ROW LEVEL SECURITY;
ALTER TABLE pauses FORCE ROW LEVEL SECURITY;
CREATE POLICY company ON pauses USING(org_id=current_setting('app.tenant_id',true)) WITH CHECK(org_id=current_setting('app.tenant_id',true));
-- The clock learns which companies are paused and whose next run is due. It writes nothing.
CREATE POLICY clock ON pauses FOR SELECT USING(current_setting('app.scope',true)='clock');
GRANT SELECT,INSERT,DELETE,UPDATE(id,tries,why,next_at) ON pauses TO portal_runtime;
COMMIT;
