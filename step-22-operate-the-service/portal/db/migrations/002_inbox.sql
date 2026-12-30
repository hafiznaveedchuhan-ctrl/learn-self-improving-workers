-- Step 7: work that starts with nobody there. Run after 001, as the migration owner.
BEGIN;
SET LOCAL search_path=portal,pg_catalog;
-- How each company's work starts. An operator writes these rows (npm run enroll).
CREATE TABLE companies(
 org_id text PRIMARY KEY DEFAULT current_setting('app.tenant_id'),
 time_zone text NOT NULL, morning time NOT NULL DEFAULT '07:00',
 -- The vault of the worker's own identity for this company, on the agent host.
 service_vault text UNIQUE,
 -- The one sender whose webhooks start work here.
 webhook_source text UNIQUE,
 -- The person whose sign-in the morning triage uses. Null is the worker's own identity.
 morning_user text);
-- Every event that woke the worker, kept so that the same event never wakes it twice.
CREATE TABLE inbox_events(
 org_id text NOT NULL DEFAULT current_setting('app.tenant_id'),
 event_key text NOT NULL, run_as text NOT NULL, trigger text NOT NULL,
 invoice text, content_hash text, request_id uuid NOT NULL,
 received_at timestamptz NOT NULL DEFAULT now(),
 -- Null until the queue has it, so an event is not lost between this table and the queue.
 queued_at timestamptz,
 PRIMARY KEY(org_id,event_key), UNIQUE(org_id,invoice,content_hash));
ALTER TABLE runs ADD COLUMN event_key text, ADD COLUMN request_id uuid,
 -- One entry for each triage that the check by code has judged.
 ADD COLUMN attempts jsonb NOT NULL DEFAULT '[]',
 ADD CONSTRAINT one_run_per_event UNIQUE(org_id,event_key);
-- The worker's own runs start from events, one for each, so they may overlap.
DROP INDEX one_open_run;
CREATE UNIQUE INDEX one_open_run ON runs(org_id,user_id) WHERE status IN ('starting','running','waiting') AND user_id<>'service' AND event_key IS NULL;

ALTER TABLE companies ENABLE ROW LEVEL SECURITY;
ALTER TABLE companies FORCE ROW LEVEL SECURITY;
ALTER TABLE inbox_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE inbox_events FORCE ROW LEVEL SECURITY;
CREATE POLICY company ON companies FOR SELECT USING(org_id=current_setting('app.tenant_id',true));
CREATE POLICY enroll ON companies FOR INSERT WITH CHECK(org_id=current_setting('app.tenant_id',true));
-- A person can put only themselves in, or take themselves out. A manager can take anybody out.
CREATE POLICY morning ON companies FOR UPDATE
 USING(org_id=current_setting('app.tenant_id',true) AND (morning_user IS NULL OR morning_user=current_setting('app.actor',true) OR current_setting('app.scope',true)='approvals'))
 WITH CHECK(org_id=current_setting('app.tenant_id',true) AND (morning_user IS NULL OR morning_user=current_setting('app.actor',true)));
-- The two readers that have no company yet: the clock, and a webhook whose sender is proved.
CREATE POLICY clock ON companies FOR SELECT USING(current_setting('app.scope',true)='clock');
CREATE POLICY sender ON companies FOR SELECT USING(current_setting('app.scope',true)='webhook' AND webhook_source=current_setting('app.source',true));
CREATE POLICY company ON inbox_events
 USING(org_id=current_setting('app.tenant_id',true)) WITH CHECK(org_id=current_setting('app.tenant_id',true));
CREATE POLICY clock ON inbox_events FOR SELECT USING(current_setting('app.scope',true)='clock' AND queued_at IS NULL);
CREATE POLICY clock ON runs FOR SELECT USING(current_setting('app.scope',true)='clock' AND status IN ('starting','running'));
-- The worker's own runs belong to the whole company.
CREATE POLICY company_runs ON runs FOR SELECT USING(org_id=current_setting('app.tenant_id',true) AND user_id='service');
GRANT SELECT ON companies TO portal_runtime;
GRANT UPDATE(morning_user) ON companies TO portal_runtime;
GRANT SELECT,INSERT,DELETE,UPDATE(queued_at) ON inbox_events TO portal_runtime;
GRANT UPDATE(attempts) ON runs TO portal_runtime;
COMMIT;
