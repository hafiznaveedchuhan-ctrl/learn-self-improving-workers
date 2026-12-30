-- Step 12: the action layer. Run after the connector's and the portal's migrations, as the migration owner.
-- The runtime role reads supplier documents, so that no caller supplies an amount. It can write nothing there.
DO $$ BEGIN
 IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='actions_runtime') THEN
 CREATE ROLE actions_runtime NOLOGIN NOBYPASSRLS;
 END IF;
END $$;
BEGIN;
GRANT USAGE ON SCHEMA inventory TO actions_runtime;
GRANT SELECT ON inventory.supplier_invoices,inventory.supplier_invoice_lines,inventory.purchase_orders,inventory.purchase_order_lines,inventory.goods_receipts,inventory.goods_receipt_lines TO actions_runtime;
CREATE SCHEMA actions;
SET LOCAL search_path=actions,pg_catalog;
-- The knowledge record: what each company allows. One rule for each row. Only the migration owner writes it.
CREATE TABLE ap_policies(
 org_id text NOT NULL, id text NOT NULL,
 -- approvals: from this amount on, so many managers must say yes. hold: nothing for this supplier. over_order: how far a bill may be over its order.
 rule text NOT NULL CHECK(rule IN ('approvals','hold','over_order')),
 action text CHECK(action IN ('mark_ready_to_pay','apply_supplier_credit')),
 supplier text, from_paisa bigint NOT NULL DEFAULT 0 CHECK(from_paisa>=0),
 approvers int CHECK(approvers BETWEEN 0 AND 5),
 note text NOT NULL DEFAULT '', PRIMARY KEY(org_id,id),
 CONSTRAINT rule_is_whole CHECK(CASE rule WHEN 'approvals' THEN action IS NOT NULL AND approvers IS NOT NULL WHEN 'hold' THEN supplier IS NOT NULL ELSE true END),
 -- A credit is on the supplier's own form, so a person always reads it.
 CONSTRAINT credits_need_a_person CHECK(NOT (rule='approvals' AND action='apply_supplier_credit' AND approvers=0)));
-- One intended action. It may wait for days.
CREATE TABLE actions(
 id uuid PRIMARY KEY, org_id text NOT NULL DEFAULT current_setting('app.tenant_id'),
 key text NOT NULL, kind text NOT NULL CHECK(kind IN ('mark_ready_to_pay','apply_supplier_credit')),
 document text NOT NULL, for_invoice text, order_id text NOT NULL, supplier text NOT NULL,
 amount_paisa bigint NOT NULL CHECK(amount_paisa>0),
 evidence jsonb NOT NULL, reason text NOT NULL DEFAULT '',
 -- The person or the worker behind the run, and the run.
 requested_by text NOT NULL, run text NOT NULL,
 needs int NOT NULL CHECK(needs>=0),
 status text NOT NULL DEFAULT 'waiting' CHECK(status IN ('waiting','rejected','refused','done','confirmed')),
 why text NOT NULL DEFAULT '', created_at timestamptz NOT NULL DEFAULT now(), UNIQUE(org_id,id));
-- The same document with the same content is one action, however often it is asked for.
CREATE UNIQUE INDEX one_action_per_key ON actions(org_id,key) WHERE status<>'refused';
CREATE INDEX waiting_actions ON actions(org_id,created_at) WHERE status='waiting';
CREATE INDEX actions_by_document ON actions(org_id,document,created_at DESC);
CREATE TABLE approvals(
 org_id text NOT NULL DEFAULT current_setting('app.tenant_id'), action uuid NOT NULL,
 user_id text NOT NULL DEFAULT current_setting('app.actor'),
 answer text NOT NULL CHECK(answer IN ('approve','reject')), because text NOT NULL DEFAULT '',
 at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(org_id,action,user_id),
 FOREIGN KEY(org_id,action) REFERENCES actions(org_id,id));
-- What was done. One row for each kind and document, ever.
CREATE TABLE ledger(
 org_id text NOT NULL DEFAULT current_setting('app.tenant_id'), action uuid NOT NULL,
 kind text NOT NULL, document text NOT NULL, amount_paisa bigint NOT NULL,
 requested_by text NOT NULL, approved_by text[] NOT NULL, at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(org_id,action), CONSTRAINT done_once UNIQUE(org_id,kind,document),
 FOREIGN KEY(org_id,action) REFERENCES actions(org_id,id));
-- Written with the ledger row, and delivered later. The accounting system gets the key with every try.
CREATE TABLE outbox(
 org_id text NOT NULL DEFAULT current_setting('app.tenant_id'), action uuid NOT NULL,
 payload jsonb NOT NULL, attempts int NOT NULL DEFAULT 0, next_at timestamptz NOT NULL DEFAULT now(),
 last_error text NOT NULL DEFAULT '', confirmation text, confirmed_at timestamptz,
 PRIMARY KEY(org_id,action), FOREIGN KEY(org_id,action) REFERENCES ledger(org_id,action));
-- The case record: every step of every document. Rows are only ever added.
CREATE TABLE case_events(
 seq bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 org_id text NOT NULL DEFAULT current_setting('app.tenant_id'), document text NOT NULL,
 step text NOT NULL CHECK(step IN ('received','matched','held','asked','approved','rejected','approval_void','refused','acted','confirmed')),
 actor text NOT NULL, run text NOT NULL DEFAULT '', detail jsonb NOT NULL DEFAULT '{}',
 -- A step that runs twice has one key, and writes one row.
 key text NOT NULL, at timestamptz NOT NULL DEFAULT now(), UNIQUE(org_id,key));
CREATE INDEX one_case ON case_events(org_id,document,seq);

DO $$ DECLARE t text; BEGIN
 FOREACH t IN ARRAY ARRAY['ap_policies','actions','approvals','ledger','outbox','case_events'] LOOP
 EXECUTE format('ALTER TABLE actions.%I ENABLE ROW LEVEL SECURITY',t);
 EXECUTE format('ALTER TABLE actions.%I FORCE ROW LEVEL SECURITY',t);
 EXECUTE format($sql$CREATE POLICY company ON actions.%I FOR SELECT USING(org_id=current_setting('app.tenant_id',true))$sql$,t);
 END LOOP;
END $$;
CREATE POLICY new ON actions FOR INSERT WITH CHECK(org_id=current_setting('app.tenant_id',true) AND status='waiting');
CREATE POLICY change ON actions FOR UPDATE USING(org_id=current_setting('app.tenant_id',true)) WITH CHECK(org_id=current_setting('app.tenant_id',true));
-- Only a signed-in person's own answer. The worker's calls never have this scope.
CREATE POLICY own_answer ON approvals FOR INSERT WITH CHECK(org_id=current_setting('app.tenant_id',true) AND user_id=current_setting('app.actor',true)
 AND current_setting('app.scope',true)='approvals' AND user_id<>'service');
-- Postgres counts the approvals too: without enough of them there is no ledger row, whatever the code does.
CREATE POLICY approved ON ledger FOR INSERT WITH CHECK(org_id=current_setting('app.tenant_id',true)
 AND EXISTS(SELECT FROM actions.actions a WHERE a.id=action AND a.status='waiting' AND a.kind=ledger.kind AND a.document=ledger.document AND a.amount_paisa=ledger.amount_paisa
  AND a.needs<=(SELECT count(*) FROM actions.approvals p WHERE p.action=a.id AND p.answer='approve')));
CREATE POLICY new ON outbox FOR INSERT WITH CHECK(org_id=current_setting('app.tenant_id',true));
CREATE POLICY delivery ON outbox FOR UPDATE USING(org_id=current_setting('app.tenant_id',true)) WITH CHECK(org_id=current_setting('app.tenant_id',true));
CREATE POLICY new ON case_events FOR INSERT WITH CHECK(org_id=current_setting('app.tenant_id',true));
-- The clock learns which companies have work left. It reads, and writes nothing.
CREATE POLICY clock ON actions FOR SELECT USING(current_setting('app.scope',true)='clock' AND status='waiting');
CREATE POLICY clock ON outbox FOR SELECT USING(current_setting('app.scope',true)='clock' AND confirmed_at IS NULL);
CREATE POLICY clock ON approvals FOR SELECT USING(current_setting('app.scope',true)='clock');

CREATE FUNCTION never_changes() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$ BEGIN
 RAISE EXCEPTION '% only grows', TG_TABLE_NAME USING ERRCODE='insufficient_privilege';
END $$;
CREATE TRIGGER only_grows BEFORE UPDATE OR DELETE OR TRUNCATE ON case_events FOR EACH STATEMENT EXECUTE FUNCTION never_changes();
CREATE TRIGGER only_grows BEFORE UPDATE OR DELETE OR TRUNCATE ON ledger FOR EACH STATEMENT EXECUTE FUNCTION never_changes();
CREATE TRIGGER only_grows BEFORE UPDATE OR DELETE OR TRUNCATE ON approvals FOR EACH STATEMENT EXECUTE FUNCTION never_changes();
CREATE FUNCTION goes_forward() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $$ BEGIN
 IF NEW.needs<OLD.needs OR (OLD.status,NEW.status) NOT IN (('waiting','waiting'),('waiting','rejected'),('waiting','refused'),('waiting','done'),('done','confirmed')) THEN
  RAISE EXCEPTION 'an action only goes forward' USING ERRCODE='insufficient_privilege';
 END IF;
 IF NEW.status='done' AND NOT EXISTS(SELECT FROM actions.ledger l WHERE l.org_id=NEW.org_id AND l.action=NEW.id) THEN
  RAISE EXCEPTION 'an action without a ledger row is not done' USING ERRCODE='insufficient_privilege';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER forward BEFORE UPDATE ON actions FOR EACH ROW EXECUTE FUNCTION goes_forward();
GRANT USAGE ON SCHEMA actions TO actions_runtime;
GRANT SELECT ON ap_policies TO actions_runtime;
GRANT SELECT,INSERT ON actions,approvals,ledger,outbox,case_events TO actions_runtime;
GRANT UPDATE(status,why,needs) ON actions TO actions_runtime;
GRANT UPDATE(attempts,next_at,last_error,confirmation,confirmed_at) ON outbox TO actions_runtime;
COMMIT;
