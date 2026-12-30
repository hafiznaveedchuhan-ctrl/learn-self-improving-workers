-- Step 11: a payment run, which is a fixed process around one agent session. Run after 004, as the migration owner.
BEGIN;
SET LOCAL search_path=portal,pg_catalog;
CREATE TABLE payment_runs(
 id uuid PRIMARY KEY,
 org_id text NOT NULL DEFAULT current_setting('app.tenant_id'),
 -- Whom it reads as: the person who started it, or the worker itself.
 user_id text NOT NULL DEFAULT current_setting('app.actor'),
 -- The event that started it. Null when a person clicked.
 event_key text, trigger text NOT NULL, request_id uuid NOT NULL,
 status text NOT NULL DEFAULT 'working' CHECK(status IN ('working','proposed','answered','ended','replaced')),
 stop_reason text, why text NOT NULL DEFAULT '',
 -- The agent's session for the exceptions, as a row of runs. Null when code settled everything.
 agent_run uuid,
 answered_by text, because text NOT NULL DEFAULT '',
 started_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(org_id,id), CONSTRAINT one_payment_run_per_event UNIQUE(org_id,event_key));
-- A second click opens the run that is at work.
CREATE UNIQUE INDEX one_working_payment_run ON payment_runs(org_id,user_id) WHERE status='working' AND event_key IS NULL;
-- Two runs that propose at the same moment: the second one's step fails, runs again, and then sees the first.
CREATE UNIQUE INDEX one_proposal ON payment_runs(org_id) WHERE status='proposed';
CREATE INDEX newest_payment_runs ON payment_runs(org_id,started_at DESC);
-- One line for each open document of the run, so no document is lost and none is settled twice.
CREATE TABLE payment_lines(
 org_id text NOT NULL DEFAULT current_setting('app.tenant_id'),
 payment_run uuid NOT NULL, document text NOT NULL,
 -- Null while nobody has decided it. A line is settled once.
 settled_by text CHECK(settled_by IN ('code','agent')),
 -- The rule, when code settled it.
 rule text,
 -- One entry of shared/src/triage-result.ts. Null while it is not settled.
 result jsonb,
 -- Why code did not settle it, or why it was taken out later.
 why text NOT NULL DEFAULT '',
 supplier text, credits jsonb NOT NULL DEFAULT '[]',
 -- Only a match that code has confirmed is proposed.
 proposed boolean NOT NULL DEFAULT false,
 answer text CHECK(answer IN ('approved','taken_out')),
 -- Set when the approval is written at the agent host, or when the records had changed before it was.
 outcome text CHECK(outcome IN ('recorded','changed')),
 PRIMARY KEY(payment_run,document),
 FOREIGN KEY(org_id,payment_run) REFERENCES payment_runs(org_id,id),
 CONSTRAINT settled_has_result CHECK((settled_by IS NULL)=(result IS NULL)),
 CONSTRAINT code_names_its_rule CHECK(settled_by IS DISTINCT FROM 'code' OR rule IS NOT NULL),
 CONSTRAINT only_matches_are_proposed CHECK(NOT proposed OR (result IS NOT NULL AND result->>'decision'='match' AND rule IS NOT NULL)),
 CONSTRAINT only_proposals_get_answers CHECK(answer IS NULL OR proposed),
 CONSTRAINT only_approved_is_recorded CHECK(outcome IS NULL OR answer IS NOT DISTINCT FROM 'approved'));

ALTER TABLE payment_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE payment_runs FORCE ROW LEVEL SECURITY;
ALTER TABLE payment_lines ENABLE ROW LEVEL SECURITY;
ALTER TABLE payment_lines FORCE ROW LEVEL SECURITY;
-- Everybody at the company reads its payment runs. Only the actor of a run writes it.
CREATE POLICY company ON payment_runs FOR SELECT USING(org_id=current_setting('app.tenant_id',true));
CREATE POLICY clock ON payment_runs FOR SELECT USING(current_setting('app.scope',true)='clock' AND status IN ('working','answered'));
CREATE POLICY own_new ON payment_runs FOR INSERT WITH CHECK(org_id=current_setting('app.tenant_id',true) AND user_id=current_setting('app.actor',true)
 AND status='working' AND answered_by IS NULL);
CREATE POLICY own ON payment_runs FOR UPDATE
 USING(org_id=current_setting('app.tenant_id',true) AND user_id=current_setting('app.actor',true))
 WITH CHECK(org_id=current_setting('app.tenant_id',true) AND user_id=current_setting('app.actor',true));
-- A manager answers what is proposed, whoever started it.
CREATE POLICY answers ON payment_runs FOR UPDATE
 USING(org_id=current_setting('app.tenant_id',true) AND current_setting('app.scope',true)='approvals' AND status='proposed')
 WITH CHECK(org_id=current_setting('app.tenant_id',true) AND current_setting('app.scope',true)='approvals' AND status='answered' AND answered_by=current_setting('app.actor',true));
-- A newer run takes the place of an older proposal that nobody has answered.
CREATE POLICY newer ON payment_runs FOR UPDATE
 USING(org_id=current_setting('app.tenant_id',true) AND status='proposed')
 WITH CHECK(org_id=current_setting('app.tenant_id',true) AND status='replaced');
CREATE POLICY company ON payment_lines FOR SELECT USING(org_id=current_setting('app.tenant_id',true));
CREATE POLICY own_new ON payment_lines FOR INSERT WITH CHECK(org_id=current_setting('app.tenant_id',true) AND answer IS NULL
 AND EXISTS(SELECT FROM payment_runs r WHERE r.id=payment_run AND r.user_id=current_setting('app.actor',true)));
CREATE POLICY own ON payment_lines FOR UPDATE USING(org_id=current_setting('app.tenant_id',true)
 AND EXISTS(SELECT FROM payment_runs r WHERE r.id=payment_run AND (r.user_id=current_setting('app.actor',true) OR (current_setting('app.scope',true)='approvals' AND r.status='proposed'))));
-- A policy can't compare the old row with the new one, and the person who started a run may write it. So a trigger
-- keeps the answer for a manager, and keeps a proposal as the manager saw it.
CREATE FUNCTION only_a_manager_answers() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$ BEGIN
 IF current_setting('app.scope',true) IS DISTINCT FROM 'approvals' THEN
  RAISE EXCEPTION 'only a manager answers a payment run' USING ERRCODE='insufficient_privilege';
 END IF;
 RETURN NEW;
END $$;
CREATE FUNCTION proposed_stays_as_shown() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$ BEGIN
 RAISE EXCEPTION 'a proposed line does not change' USING ERRCODE='insufficient_privilege';
END $$;
CREATE TRIGGER answer BEFORE UPDATE ON payment_runs FOR EACH ROW
 WHEN ((NEW.status='answered' AND OLD.status<>'answered') OR (NEW.answered_by,NEW.because) IS DISTINCT FROM (OLD.answered_by,OLD.because))
 EXECUTE FUNCTION only_a_manager_answers();
CREATE TRIGGER answer BEFORE UPDATE ON payment_lines FOR EACH ROW
 WHEN (NEW.answer IS DISTINCT FROM OLD.answer) EXECUTE FUNCTION only_a_manager_answers();
CREATE TRIGGER as_shown BEFORE UPDATE ON payment_lines FOR EACH ROW
 WHEN (OLD.proposed AND (NEW.proposed,NEW.settled_by,NEW.rule,NEW.result,NEW.supplier,NEW.credits) IS DISTINCT FROM (OLD.proposed,OLD.settled_by,OLD.rule,OLD.result,OLD.supplier,OLD.credits))
 EXECUTE FUNCTION proposed_stays_as_shown();
GRANT SELECT,INSERT ON payment_runs,payment_lines TO portal_runtime;
GRANT UPDATE(status,stop_reason,why,agent_run,answered_by,because) ON payment_runs TO portal_runtime;
GRANT UPDATE(settled_by,rule,result,why,supplier,credits,proposed,answer,outcome) ON payment_lines TO portal_runtime;
COMMIT;
