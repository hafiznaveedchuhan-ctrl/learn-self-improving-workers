-- Step 23: what Stockroom may bill, what a company disputes, and what it gets back. Run after 007, as the migration owner.
-- PRICING.md says what one closed invoice is. Postgres holds the hard part of it: no row here without accounting's confirmation.
BEGIN;
SET LOCAL search_path=actions,pg_catalog;
ALTER TABLE case_events DROP CONSTRAINT case_events_step_check,
 ADD CONSTRAINT case_events_step_check CHECK(step IN ('received','matched','held','asked','approved','rejected','approval_void','refused','acted','confirmed','answered','opened','reviewed','paused','resumed','disputed','dispute_decided'));

-- Whom Stripe knows this company as. scripts/billing-setup.ts writes it, as the migration owner. Without a row nothing is sent.
CREATE TABLE billing_accounts(
 org_id text PRIMARY KEY, customer text NOT NULL UNIQUE CHECK(customer LIKE 'cus\_%'), subscription text NOT NULL UNIQUE,
 since timestamptz NOT NULL DEFAULT now());

-- One closed invoice of one company. The key is what Stripe hears, so the same invoice is the same event for ever.
CREATE TABLE outcomes(
 org_id text NOT NULL DEFAULT current_setting('app.tenant_id'), action uuid NOT NULL,
 invoice text NOT NULL, key text NOT NULL UNIQUE, confirmed_at timestamptz NOT NULL,
 price_cents integer NOT NULL CHECK(price_cents>0), noted_at timestamptz NOT NULL DEFAULT now(),
 -- When it was first sent to Stripe, and when Stripe had it. Between the two nobody knows.
 sent_at timestamptz, metered_at timestamptz,
 -- Taken back before it was sent, so it is never billed.
 void_at timestamptz,
 -- Why a person has to look: Stripe forgets a key after a day, so an old one is never sent again blindly.
 stuck text NOT NULL DEFAULT '',
 PRIMARY KEY(org_id,action), CONSTRAINT billed_once UNIQUE(org_id,invoice), FOREIGN KEY(org_id,action) REFERENCES outbox(org_id,action),
 CONSTRAINT sent_before_metered CHECK(metered_at IS NULL OR sent_at IS NOT NULL), CONSTRAINT void_is_unsent CHECK(void_at IS NULL OR sent_at IS NULL));
CREATE INDEX unmetered ON outcomes(org_id,confirmed_at) WHERE metered_at IS NULL AND void_at IS NULL;

CREATE TABLE disputes(
 id uuid PRIMARY KEY, org_id text NOT NULL DEFAULT current_setting('app.tenant_id'), invoice text NOT NULL,
 opened_by text NOT NULL DEFAULT current_setting('app.actor'), because text NOT NULL CHECK(because<>'' AND length(because)<=300), opened_at timestamptz NOT NULL DEFAULT now(),
 status text NOT NULL DEFAULT 'open' CHECK(status IN ('open','credited','kept')),
 decided_by text, answer text CHECK(answer<>'' AND length(answer)<=500), decided_at timestamptz,
 CONSTRAINT disputed_once UNIQUE(org_id,invoice), FOREIGN KEY(org_id,invoice) REFERENCES outcomes(org_id,invoice), UNIQUE(org_id,id),
 CONSTRAINT a_decision_is_whole CHECK((status='open')=(decided_by IS NULL) AND (status='open')=(answer IS NULL) AND (status='open')=(decided_at IS NULL)));

-- What a company gets back for one closed invoice, once, whatever the reason.
CREATE TABLE credits(
 id uuid PRIMARY KEY, org_id text NOT NULL DEFAULT current_setting('app.tenant_id'), invoice text NOT NULL,
 why text NOT NULL CHECK(why IN ('dispute','taken_back')), dispute uuid, cents integer NOT NULL CHECK(cents>0), at timestamptz NOT NULL DEFAULT now(),
 sent_at timestamptz, stripe_id text, issued_at timestamptz,
 CONSTRAINT credited_once UNIQUE(org_id,invoice), FOREIGN KEY(org_id,invoice) REFERENCES outcomes(org_id,invoice), FOREIGN KEY(org_id,dispute) REFERENCES disputes(org_id,id),
 CONSTRAINT a_dispute_has_a_name CHECK((why='dispute')=(dispute IS NOT NULL)), CONSTRAINT issued_is_whole CHECK((stripe_id IS NULL)=(issued_at IS NULL)));

DO $$ DECLARE t text; BEGIN
 FOREACH t IN ARRAY ARRAY['billing_accounts','outcomes','disputes','credits'] LOOP
 EXECUTE format('ALTER TABLE actions.%I ENABLE ROW LEVEL SECURITY',t);
 EXECUTE format('ALTER TABLE actions.%I FORCE ROW LEVEL SECURITY',t);
 EXECUTE format($sql$CREATE POLICY company ON actions.%I FOR SELECT USING(org_id=current_setting('app.tenant_id',true))$sql$,t);
 END LOOP;
END $$;
-- The rail of this step: only a payment that accounting has confirmed, at its own time, and that nobody took back.
CREATE POLICY confirmed ON outcomes FOR INSERT WITH CHECK(org_id=current_setting('app.tenant_id',true) AND sent_at IS NULL AND metered_at IS NULL AND void_at IS NULL
 AND EXISTS(SELECT FROM actions.actions a JOIN actions.outbox o ON o.org_id=a.org_id AND o.action=a.id
  WHERE a.org_id=outcomes.org_id AND a.id=outcomes.action AND a.kind='mark_ready_to_pay' AND a.document=outcomes.invoice AND a.status='confirmed' AND o.confirmed_at=outcomes.confirmed_at)
 AND NOT EXISTS(SELECT FROM actions.actions w WHERE w.org_id=outcomes.org_id AND w.corrects=outcomes.action AND w.status IN ('done','confirmed')));
CREATE POLICY metering ON outcomes FOR UPDATE USING(org_id=current_setting('app.tenant_id',true) AND metered_at IS NULL AND void_at IS NULL) WITH CHECK(org_id=current_setting('app.tenant_id',true));
CREATE POLICY own_dispute ON disputes FOR INSERT WITH CHECK(org_id=current_setting('app.tenant_id',true) AND current_setting('app.scope',true)='approvals' AND opened_by=current_setting('app.actor',true) AND opened_by<>'service' AND status='open');
CREATE POLICY one_decision ON disputes FOR UPDATE USING(org_id=current_setting('app.tenant_id',true) AND status='open') WITH CHECK(org_id=current_setting('app.tenant_id',true) AND decided_by=current_setting('app.actor',true) AND decided_by<>opened_by AND decided_by<>'service');
-- No credit without its reason in the records: a dispute that was decided for the company, or a payment that was taken back.
CREATE POLICY with_a_reason ON credits FOR INSERT WITH CHECK(org_id=current_setting('app.tenant_id',true) AND sent_at IS NULL AND issued_at IS NULL
 AND cents=(SELECT o.price_cents FROM actions.outcomes o WHERE o.org_id=credits.org_id AND o.invoice=credits.invoice)
 AND CASE why WHEN 'dispute' THEN EXISTS(SELECT FROM actions.disputes d WHERE d.org_id=credits.org_id AND d.id=credits.dispute AND d.invoice=credits.invoice AND d.status='credited')
  ELSE EXISTS(SELECT FROM actions.outcomes o JOIN actions.actions w ON w.org_id=o.org_id AND w.corrects=o.action WHERE o.org_id=credits.org_id AND o.invoice=credits.invoice AND w.status IN ('done','confirmed')) END);
CREATE POLICY issuing ON credits FOR UPDATE USING(org_id=current_setting('app.tenant_id',true) AND issued_at IS NULL) WITH CHECK(org_id=current_setting('app.tenant_id',true));
-- The clock only learns which companies have an account.
CREATE POLICY clock ON billing_accounts FOR SELECT USING(current_setting('app.scope',true)='clock');

GRANT SELECT ON billing_accounts TO actions_runtime;
GRANT SELECT,INSERT ON outcomes,disputes,credits TO actions_runtime;
GRANT UPDATE(sent_at,metered_at,void_at,stuck) ON outcomes TO actions_runtime;
GRANT UPDATE(status,decided_by,answer,decided_at) ON disputes TO actions_runtime;
GRANT UPDATE(sent_at,stripe_id,issued_at) ON credits TO actions_runtime;
COMMIT;
