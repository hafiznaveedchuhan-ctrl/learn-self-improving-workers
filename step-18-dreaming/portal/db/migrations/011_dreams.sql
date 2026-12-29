-- Step 18: the second loop. One row for each dream of one company. Run after 010, as the migration owner.
-- The candidates are files in R2 (src/storage.ts). Nothing here publishes one, and no run can read this table.
BEGIN;
SET LOCAL search_path=portal,pg_catalog;
-- What a run was for. A dream never reads an eval's. Written once, with the run.
ALTER TABLE runs ADD COLUMN purpose text NOT NULL DEFAULT 'work' CHECK(purpose IN ('work','eval'));
CREATE TABLE dreams(
 org_id text NOT NULL DEFAULT current_setting('app.tenant_id'),
 id uuid PRIMARY KEY,
 -- The week, or the version after a rollback. The same one never starts two.
 event_key text NOT NULL, trigger text NOT NULL,
 -- The sessions that it could read started between these two.
 since timestamptz NOT NULL, until timestamptz NOT NULL DEFAULT now(),
 status text NOT NULL DEFAULT 'working' CHECK(status IN ('working','ended')),
 stop_reason text, why text NOT NULL DEFAULT '',
 -- The sessions that the host has read, and the memory versions that it was given.
 sessions jsonb NOT NULL DEFAULT '[]', memory jsonb NOT NULL DEFAULT '[]',
 -- The id of each candidate and the hash of its file.
 candidates jsonb NOT NULL DEFAULT '[]',
 refused integer NOT NULL DEFAULT 0 CHECK(refused>=0),
 dollars numeric(12,6) NOT NULL DEFAULT 0 CHECK(dollars>=0),
 -- The most that a dream at work may still cost.
 reserved numeric(12,6) NOT NULL DEFAULT 0 CHECK(reserved>=0),
 turns integer NOT NULL DEFAULT 0, input_tokens integer NOT NULL DEFAULT 0, output_tokens integer NOT NULL DEFAULT 0,
 -- The model and the versions of the config that dreamt, and what the loop did.
 dreamt_by text NOT NULL DEFAULT '', trace jsonb NOT NULL DEFAULT '[]',
 started_at timestamptz NOT NULL DEFAULT now(), ended_at timestamptz,
 UNIQUE(org_id,event_key),
 CONSTRAINT ended_has_reason CHECK((status='ended')=(stop_reason IS NOT NULL) AND (status='ended')=(ended_at IS NOT NULL)));
CREATE INDEX dreams_of_a_month ON dreams(org_id,started_at);
ALTER TABLE dreams ENABLE ROW LEVEL SECURITY;
ALTER TABLE dreams FORCE ROW LEVEL SECURITY;
-- A dream starts in the transaction that has asked for the budget, and only the dream's own scope goes on with it.
CREATE POLICY start ON dreams FOR INSERT WITH CHECK(org_id=current_setting('app.tenant_id',true) AND current_setting('app.scope',true)='budget');
CREATE POLICY company ON dreams FOR SELECT USING(org_id=current_setting('app.tenant_id',true) AND current_setting('app.scope',true) IN ('budget','dream','approvals'));
CREATE POLICY goes_on ON dreams FOR UPDATE
 USING(org_id=current_setting('app.tenant_id',true) AND current_setting('app.scope',true)='dream')
 WITH CHECK(org_id=current_setting('app.tenant_id',true) AND current_setting('app.scope',true)='dream');
CREATE POLICY clock ON dreams FOR SELECT USING(current_setting('app.scope',true)='clock' AND status='working');
-- A dream sees the finished work of everybody at its one company. The second policy also narrows what the older ones allow.
CREATE POLICY dream ON runs FOR SELECT USING(org_id=current_setting('app.tenant_id',true) AND current_setting('app.scope',true)='dream');
CREATE POLICY dream_reads_finished_work ON runs AS RESTRICTIVE FOR SELECT
 USING(coalesce(current_setting('app.scope',true),'')<>'dream' OR (purpose='work' AND status='ended'));
GRANT SELECT,INSERT ON dreams TO portal_runtime;
GRANT UPDATE(status,stop_reason,why,sessions,memory,candidates,refused,dollars,reserved,turns,input_tokens,output_tokens,dreamt_by,trace,ended_at) ON dreams TO portal_runtime;
COMMIT;
