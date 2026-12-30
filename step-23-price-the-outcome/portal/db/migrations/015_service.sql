-- Step 22: the service levels, the alerts, Stockroom's hold on one company, and the incidents that its customers read about.
-- Run after 014, as the migration owner. SERVICE.md explains the levels and the alerts, and INCIDENT.md the incidents.
BEGIN;
SET LOCAL search_path=portal,pg_catalog;
-- What Stockroom has promised this company. An operator sets it with npm run enroll.
ALTER TABLE companies ADD COLUMN plan text NOT NULL DEFAULT 'standard' CHECK(plan IN ('standard','priority')),
-- What Stockroom's own pages call this company in an address. No request names a company by its id.
 ADD COLUMN service_ref uuid NOT NULL UNIQUE DEFAULT gen_random_uuid();

-- One row for each level and day. The job writes it every five minutes, so today's row is the newest measurement.
CREATE TABLE slo_results(
 org_id text NOT NULL DEFAULT current_setting('app.tenant_id'),
 level text NOT NULL CHECK(level IN ('triage','answer','first_time_right','morning_report')),
 day date NOT NULL DEFAULT (now() AT TIME ZONE 'UTC')::date,
 plan text NOT NULL, target numeric(4,3) NOT NULL CHECK(target>0 AND target<1),
 -- "of" counts what can be judged now. "waiting" is not late yet, and "late" is missed and still not done.
 met integer NOT NULL CHECK(met>=0), of integer NOT NULL CHECK(of>=met),
 waiting integer NOT NULL DEFAULT 0 CHECK(waiting>=0), late integer NOT NULL DEFAULT 0 CHECK(late>=0),
 since timestamptz NOT NULL, measured_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(org_id,level,day));

-- One row for each problem of one company, from its first sight to its end. The same problem never has two open rows.
CREATE TABLE alerts(
 id uuid PRIMARY KEY,
 org_id text NOT NULL DEFAULT current_setting('app.tenant_id'),
 symptom text NOT NULL CHECK(symptom IN ('inbox_growing','case_silent','answer_waiting','worker_stopped','holds_rising','errors_rising','dead_letters','budget_near','level_missed','hold_long')),
 urgency text NOT NULL CHECK(urgency IN ('page','day')),
 words text NOT NULL, link text NOT NULL, runbook text NOT NULL,
 opened_at timestamptz NOT NULL DEFAULT now(), last_seen_at timestamptz NOT NULL DEFAULT now(), closed_at timestamptz,
 -- When the pager had it. Null until then, so a crash between the two loses no page.
 paged_at timestamptz);
CREATE UNIQUE INDEX one_open_alert ON alerts(org_id,symptom) WHERE closed_at IS NULL;

-- Stockroom stops the worker for one company. The pause after a fault is another thing (portal.pauses), and neither ends the other.
CREATE TABLE holds(
 id uuid PRIMARY KEY,
 org_id text NOT NULL,
 because text NOT NULL CHECK(because<>'' AND length(because)<=300), begun_by text NOT NULL, since timestamptz NOT NULL DEFAULT now(),
 ended_because text CHECK(ended_because<>'' AND length(ended_because)<=300), ended_by text, ended_at timestamptz,
 -- When the case record had each of the two.
 told_at timestamptz, end_told_at timestamptz,
 CONSTRAINT an_end_is_whole CHECK((ended_at IS NULL)=(ended_by IS NULL) AND (ended_at IS NULL)=(ended_because IS NULL)));
CREATE UNIQUE INDEX one_open_hold ON holds(org_id) WHERE ended_at IS NULL;

CREATE TABLE service_incidents(
 id uuid PRIMARY KEY, org_id text NOT NULL,
 severity integer NOT NULL CHECK(severity BETWEEN 1 AND 3),
 opened_by text NOT NULL, opened_at timestamptz NOT NULL DEFAULT now(), closed_by text, closed_at timestamptz,
 CONSTRAINT an_end_has_a_name CHECK((closed_at IS NULL)=(closed_by IS NULL)), UNIQUE(org_id,id));
-- What the company reads, in the order it was said. Nothing that was said is ever changed.
CREATE TABLE service_updates(
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, org_id text NOT NULL, incident uuid NOT NULL,
 said_by text NOT NULL, words text NOT NULL CHECK(words<>'' AND length(words)<=1000), at timestamptz NOT NULL DEFAULT now(),
 FOREIGN KEY(org_id,incident) REFERENCES service_incidents(org_id,id));

DO $$ DECLARE t text; BEGIN
 FOREACH t IN ARRAY ARRAY['slo_results','alerts','holds','service_incidents','service_updates'] LOOP
 EXECUTE format('ALTER TABLE portal.%I ENABLE ROW LEVEL SECURITY',t);
 EXECUTE format('ALTER TABLE portal.%I FORCE ROW LEVEL SECURITY',t);
 -- Stockroom's operators see how the service of every company is. They write only as themselves.
 EXECUTE format($sql$CREATE POLICY operator_reads ON portal.%I FOR SELECT USING(current_setting('app.scope',true)='operate')$sql$,t);
 END LOOP;
 -- A company's own people read all of these but the alerts, which are Stockroom's own work.
 FOREACH t IN ARRAY ARRAY['slo_results','holds','service_incidents','service_updates'] LOOP
 EXECUTE format($sql$CREATE POLICY company ON portal.%I FOR SELECT USING(org_id=current_setting('app.tenant_id',true))$sql$,t);
 END LOOP;
END $$;
CREATE POLICY operator_reads ON companies FOR SELECT USING(current_setting('app.scope',true)='operate');
CREATE POLICY operator_reads ON pauses FOR SELECT USING(current_setting('app.scope',true)='operate');

-- The job measures one company in each transaction.
CREATE POLICY job_new ON slo_results FOR INSERT WITH CHECK(org_id=current_setting('app.tenant_id',true) AND current_setting('app.scope',true)='service');
CREATE POLICY job_again ON slo_results FOR UPDATE USING(org_id=current_setting('app.tenant_id',true) AND current_setting('app.scope',true)='service')
 WITH CHECK(org_id=current_setting('app.tenant_id',true) AND current_setting('app.scope',true)='service');
CREATE POLICY job ON alerts USING(org_id=current_setting('app.tenant_id',true) AND current_setting('app.scope',true)='service')
 WITH CHECK(org_id=current_setting('app.tenant_id',true) AND current_setting('app.scope',true)='service');
CREATE POLICY job ON reviews FOR SELECT USING(org_id=current_setting('app.tenant_id',true) AND current_setting('app.scope',true)='service');
CREATE POLICY job_told ON holds FOR UPDATE USING(org_id=current_setting('app.tenant_id',true) AND current_setting('app.scope',true)='service')
 WITH CHECK(org_id=current_setting('app.tenant_id',true) AND current_setting('app.scope',true)='service');
-- The clock starts nothing for a company on hold, and tells the case record what it has not heard yet.
CREATE POLICY clock ON holds FOR SELECT USING(current_setting('app.scope',true)='clock' AND (ended_at IS NULL OR told_at IS NULL OR end_told_at IS NULL));

CREATE POLICY operator_begins ON holds FOR INSERT WITH CHECK(current_setting('app.scope',true)='operate' AND begun_by=current_setting('app.actor',true) AND ended_at IS NULL AND told_at IS NULL
 AND EXISTS(SELECT FROM companies c WHERE c.org_id=holds.org_id));
CREATE POLICY operator_ends ON holds FOR UPDATE USING(current_setting('app.scope',true)='operate' AND ended_at IS NULL)
 WITH CHECK(current_setting('app.scope',true)='operate' AND ended_at IS NOT NULL AND ended_by=current_setting('app.actor',true));
CREATE POLICY operator_opens ON service_incidents FOR INSERT WITH CHECK(current_setting('app.scope',true)='operate' AND opened_by=current_setting('app.actor',true) AND closed_at IS NULL
 AND EXISTS(SELECT FROM companies c WHERE c.org_id=service_incidents.org_id));
CREATE POLICY operator_closes ON service_incidents FOR UPDATE USING(current_setting('app.scope',true)='operate' AND closed_at IS NULL)
 WITH CHECK(current_setting('app.scope',true)='operate' AND closed_by=current_setting('app.actor',true));
CREATE POLICY operator_says ON service_updates FOR INSERT WITH CHECK(current_setting('app.scope',true)='operate' AND said_by=current_setting('app.actor',true)
 AND EXISTS(SELECT FROM service_incidents i WHERE (i.org_id,i.id)=(service_updates.org_id,service_updates.incident) AND i.closed_at IS NULL));

GRANT SELECT,INSERT ON slo_results,alerts,holds,service_incidents,service_updates TO portal_runtime;
GRANT UPDATE(plan,target,met,of,waiting,late,since,measured_at) ON slo_results TO portal_runtime;
GRANT UPDATE(words,link,last_seen_at,closed_at,paged_at) ON alerts TO portal_runtime;
-- Who stopped a company and why never changes.
GRANT UPDATE(ended_because,ended_by,ended_at,told_at,end_told_at) ON holds TO portal_runtime;
GRANT UPDATE(closed_by,closed_at) ON service_incidents TO portal_runtime;
COMMIT;
