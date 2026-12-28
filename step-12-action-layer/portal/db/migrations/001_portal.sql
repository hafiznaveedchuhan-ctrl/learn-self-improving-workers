-- Step 6: which vault belongs to whom, and who started which run.
-- Run once as the migration owner. The portal's login takes this role for each transaction.
-- It has no right in any other schema, so the portal can't read supplier documents.
DO $$ BEGIN
 IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='portal_runtime') THEN
 CREATE ROLE portal_runtime NOLOGIN NOBYPASSRLS;
 END IF;
END $$;
BEGIN;
CREATE SCHEMA portal;
SET LOCAL search_path=portal,pg_catalog;
-- The id of a vault on the agent host, never the credential in it.
CREATE TABLE vaults(
 org_id text NOT NULL DEFAULT current_setting('app.tenant_id'),
 user_id text NOT NULL DEFAULT current_setting('app.actor'),
 vault_id text NOT NULL UNIQUE, ends_at timestamptz NOT NULL,
 PRIMARY KEY(org_id,user_id));
CREATE TABLE runs(
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 org_id text NOT NULL DEFAULT current_setting('app.tenant_id'),
 user_id text NOT NULL DEFAULT current_setting('app.actor'),
 session_id text UNIQUE, trigger text NOT NULL,
 status text NOT NULL DEFAULT 'starting' CHECK(status IN ('starting','running','waiting','ended','interrupted')),
 -- The number of the last event this row was written from, so an older reading never wins.
 seen int NOT NULL DEFAULT 0,
 stop_reason text, accepted boolean, sign_in_again boolean NOT NULL DEFAULT false,
 dollars numeric(12,6) NOT NULL DEFAULT 0, turns int NOT NULL DEFAULT 0,
 pending jsonb NOT NULL DEFAULT '[]', answer text NOT NULL DEFAULT '',
 answered_by text, started_at timestamptz NOT NULL DEFAULT now());
-- One open run per person, so a second click never pays for a second run.
CREATE UNIQUE INDEX one_open_run ON runs(org_id,user_id) WHERE status IN ('starting','running','waiting');
CREATE INDEX newest_runs ON runs(org_id,user_id,started_at DESC);
ALTER TABLE vaults ENABLE ROW LEVEL SECURITY;
ALTER TABLE vaults FORCE ROW LEVEL SECURITY;
ALTER TABLE runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE runs FORCE ROW LEVEL SECURITY;
CREATE POLICY own ON vaults
 USING(org_id=current_setting('app.tenant_id',true) AND user_id=current_setting('app.actor',true))
 WITH CHECK(org_id=current_setting('app.tenant_id',true) AND user_id=current_setting('app.actor',true));
CREATE POLICY own ON runs
 USING(org_id=current_setting('app.tenant_id',true) AND user_id=current_setting('app.actor',true))
 WITH CHECK(org_id=current_setting('app.tenant_id',true) AND user_id=current_setting('app.actor',true));
-- A manager answers the proposals of the whole company, and sees no finished run of anybody else.
CREATE POLICY approvals_read ON runs FOR SELECT
 USING(org_id=current_setting('app.tenant_id',true) AND current_setting('app.scope',true)='approvals' AND status IN ('running','waiting'));
CREATE POLICY approvals_write ON runs FOR UPDATE
 USING(org_id=current_setting('app.tenant_id',true) AND current_setting('app.scope',true)='approvals' AND status IN ('running','waiting'))
 WITH CHECK(org_id=current_setting('app.tenant_id',true) AND current_setting('app.scope',true)='approvals');
GRANT USAGE ON SCHEMA portal TO portal_runtime;
GRANT SELECT,INSERT ON vaults,runs TO portal_runtime;
GRANT UPDATE(vault_id,ends_at) ON vaults TO portal_runtime;
GRANT UPDATE(session_id,status,seen,stop_reason,accepted,sign_in_again,dollars,turns,pending,answer,answered_by) ON runs TO portal_runtime;
COMMIT;
