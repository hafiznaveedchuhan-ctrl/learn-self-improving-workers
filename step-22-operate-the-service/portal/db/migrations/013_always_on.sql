-- Step 20: one run at a time on a case, follow-ups, questions to the clerks, and one word at the end of every run.
-- Run after 012, as the migration owner. The leases and the timers themselves are in the CaseLease objects (src/case-lease.ts).
BEGIN;
SET LOCAL search_path=portal,pg_catalog;
ALTER TABLE payment_runs
 -- The one document that a follow-up or an answer is about. Null when the run looks at every open document.
 ADD COLUMN about text,
 -- The cases that this run has asked for, written before it takes them, so that they can always be given back.
 ADD COLUMN cases text[] NOT NULL DEFAULT '{}',
 -- Open documents that another run was at work on. This run left them alone.
 ADD COLUMN elsewhere text[] NOT NULL DEFAULT '{}';
GRANT UPDATE(cases,elsewhere) ON payment_runs TO portal_runtime;

-- What an agent's session asked to look at again. The timer is made from this row.
CREATE TABLE follow_ups(
 org_id text NOT NULL DEFAULT current_setting('app.tenant_id'),
 run uuid NOT NULL,
 -- The number of the event in its session, so a second reading of the session adds nothing.
 seq integer NOT NULL,
 document text NOT NULL, set_at timestamptz NOT NULL, due_at timestamptz NOT NULL,
 waits_for text NOT NULL CHECK(waits_for IN ('delivery','credit_note','order_change','other')),
 PRIMARY KEY(run,seq));
CREATE INDEX follow_ups_by_document ON follow_ups(org_id,document,set_at);

-- What the worker needs to know from a person of the company.
CREATE TABLE questions(
 id uuid PRIMARY KEY,
 org_id text NOT NULL DEFAULT current_setting('app.tenant_id'),
 document text NOT NULL,
 -- The payment run that asked, and whom it read as. The answer wakes the worker as the same one.
 run uuid NOT NULL, run_as text NOT NULL DEFAULT current_setting('app.actor'),
 asks text NOT NULL,
 -- The verdict in short. While it stays the same, nobody is asked a second time.
 verdict text NOT NULL,
 asked_at timestamptz NOT NULL DEFAULT now(),
 answer text CHECK(answer<>'' AND length(answer)<=500), answered_by text, answered_at timestamptz,
 -- Set when nobody needs to answer any more: the document was settled, or the verdict is another one now.
 closed_at timestamptz,
 CONSTRAINT an_answer_is_whole CHECK((answer IS NULL)=(answered_by IS NULL) AND (answer IS NULL)=(answered_at IS NULL)),
 FOREIGN KEY(org_id,run) REFERENCES payment_runs(org_id,id));
CREATE UNIQUE INDEX one_open_question ON questions(org_id,document) WHERE answer IS NULL AND closed_at IS NULL;
CREATE INDEX questions_by_document ON questions(org_id,document,asked_at DESC);

-- How each run ended for the people of the company: one message, nothing, or a question. Nothing leaves the portal.
CREATE TABLE dispatches(
 run uuid PRIMARY KEY,
 org_id text NOT NULL DEFAULT current_setting('app.tenant_id'),
 kind text NOT NULL CHECK(kind IN ('message','nothing','question')),
 subject text NOT NULL, words text NOT NULL,
 -- True for a payment run, which everybody at the company may open. False for a session of the agent alone.
 payment boolean NOT NULL,
 -- The day of a morning's report. There is one for each company and morning.
 morning date, at timestamptz NOT NULL DEFAULT now(),
 CONSTRAINT a_morning_is_a_report CHECK(morning IS NULL OR kind='message'),
 CONSTRAINT one_report_a_morning UNIQUE(org_id,morning));
CREATE INDEX newest_dispatches ON dispatches(org_id,at DESC);

DO $$ DECLARE t text; BEGIN
 FOREACH t IN ARRAY ARRAY['follow_ups','questions','dispatches'] LOOP
 EXECUTE format('ALTER TABLE portal.%I ENABLE ROW LEVEL SECURITY',t);
 EXECUTE format('ALTER TABLE portal.%I FORCE ROW LEVEL SECURITY',t);
 EXECUTE format($sql$CREATE POLICY company ON portal.%I FOR SELECT USING(org_id=current_setting('app.tenant_id',true))$sql$,t);
 END LOOP;
END $$;
CREATE POLICY own_run ON follow_ups FOR INSERT WITH CHECK(org_id=current_setting('app.tenant_id',true)
 AND EXISTS(SELECT FROM runs r WHERE r.id=run AND r.org_id=current_setting('app.tenant_id',true) AND r.user_id=current_setting('app.actor',true)));
CREATE POLICY own_run ON questions FOR INSERT WITH CHECK(org_id=current_setting('app.tenant_id',true) AND run_as=current_setting('app.actor',true) AND answer IS NULL AND closed_at IS NULL
 AND EXISTS(SELECT FROM payment_runs r WHERE r.id=run AND r.user_id=current_setting('app.actor',true)));
-- An answer is a person's own, and only while the question is open. A run may close a question, and never answer one.
CREATE POLICY open_ones ON questions FOR UPDATE USING(org_id=current_setting('app.tenant_id',true) AND answer IS NULL AND closed_at IS NULL)
 WITH CHECK(org_id=current_setting('app.tenant_id',true) AND ((answer IS NULL AND closed_at IS NOT NULL)
  OR (closed_at IS NULL AND answered_by=current_setting('app.actor',true) AND answered_by NOT IN ('service',''))));
CREATE POLICY own_run ON dispatches FOR INSERT WITH CHECK(org_id=current_setting('app.tenant_id',true)
 AND (EXISTS(SELECT FROM payment_runs r WHERE r.id=run AND r.user_id=current_setting('app.actor',true)) OR EXISTS(SELECT FROM runs r WHERE r.id=run AND r.user_id=current_setting('app.actor',true))));
GRANT SELECT,INSERT ON follow_ups,questions,dispatches TO portal_runtime;
GRANT UPDATE(answer,answered_by,answered_at,closed_at) ON questions TO portal_runtime;
COMMIT;
