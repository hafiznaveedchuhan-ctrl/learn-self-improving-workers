-- Step 21: the weekly sample of closed invoices, the queue of Stockroom's reviewers, and what they found.
-- Run after 013, as the migration owner. The looks themselves are in the case record of actions/.
BEGIN;
SET LOCAL search_path=portal,pg_catalog;
CREATE TABLE review_samples(
 id uuid PRIMARY KEY,
 org_id text NOT NULL DEFAULT current_setting('app.tenant_id'),
 -- The Monday, by the company's own clock.
 week date NOT NULL,
 -- What accounting confirmed in this time. The next sample begins where this one ends, so no closed invoice is left out.
 since timestamptz NOT NULL, until timestamptz NOT NULL DEFAULT now(),
 status text NOT NULL DEFAULT 'working' CHECK(status IN ('working','ready')),
 -- The random share in percent, and why it is that much.
 share integer CHECK(share BETWEEN 1 AND 100), why text NOT NULL DEFAULT '',
 closed integer CHECK(closed>=0), random integer CHECK(random>=0), by_risk integer CHECK(by_risk>=0),
 created_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(org_id,week), UNIQUE(org_id,id), CHECK(since<until),
 CONSTRAINT ready_has_numbers CHECK(status='working' OR (share IS NOT NULL AND closed IS NOT NULL AND random IS NOT NULL AND by_risk IS NOT NULL)));
CREATE TABLE review_queue(
 id uuid PRIMARY KEY,
 org_id text NOT NULL DEFAULT current_setting('app.tenant_id'),
 sample uuid NOT NULL, document text NOT NULL,
 -- The confirmed payment mark in the action layer, and the run that asked for it.
 action uuid NOT NULL, run text NOT NULL, closed_at timestamptz NOT NULL,
 -- True when it was drawn by lot. Only these say something about all closed invoices.
 random boolean NOT NULL,
 -- The risk rules that would have picked it in any case.
 risks text[] NOT NULL DEFAULT '{}',
 status text NOT NULL DEFAULT 'queued' CHECK(status IN ('queued','done')), done_by text,
 CONSTRAINT done_has_a_reviewer CHECK((status='done')=(done_by IS NOT NULL)),
 CONSTRAINT picked_for_a_reason CHECK(random OR cardinality(risks)>0),
 UNIQUE(sample,document), UNIQUE(org_id,id), FOREIGN KEY(org_id,sample) REFERENCES review_samples(org_id,id));
CREATE INDEX open_reviews ON review_queue(closed_at) WHERE status='queued';
CREATE TABLE reviews(
 id uuid PRIMARY KEY,
 org_id text NOT NULL, sample uuid NOT NULL, document text NOT NULL, random boolean NOT NULL,
 reviewer text NOT NULL,
 outcome text NOT NULL CHECK(outcome IN ('correct','minor_error','wrong')),
 error text CHECK(error IN ('wrong_amount','wrong_supplier','missed_credit','wrong_action','should_have_been_held')),
 because text NOT NULL CHECK(because<>'' AND length(because)<=500),
 -- Other documents that it is about, and the actions that have to be taken back.
 also text[] NOT NULL DEFAULT '{}', corrects uuid[] NOT NULL DEFAULT '{}',
 -- Would a clerk understand the worker's message? The reviewer's word, and the judge's of the evals beside it.
 clear boolean, judge_clear boolean, judged_by text,
 at timestamptz NOT NULL DEFAULT now(),
 -- When the action layer had the finding.
 told_at timestamptz,
 CONSTRAINT an_error_has_a_type CHECK((outcome='correct')=(error IS NULL)),
 CONSTRAINT only_a_wrong_one_is_corrected CHECK(outcome='wrong' OR cardinality(corrects)=0),
 CONSTRAINT a_mark_has_a_judge CHECK((judge_clear IS NULL)=(judged_by IS NULL)),
 FOREIGN KEY(org_id,id) REFERENCES review_queue(org_id,id));
CREATE INDEX reviews_of_a_sample ON reviews(org_id,sample);

DO $$ DECLARE t text; BEGIN
 FOREACH t IN ARRAY ARRAY['review_samples','review_queue','reviews'] LOOP
 EXECUTE format('ALTER TABLE portal.%I ENABLE ROW LEVEL SECURITY',t);
 EXECUTE format('ALTER TABLE portal.%I FORCE ROW LEVEL SECURITY',t);
 END LOOP;
END $$;
-- The sample's own work, for one company.
CREATE POLICY sampler ON review_samples USING(org_id=current_setting('app.tenant_id',true) AND current_setting('app.scope',true)='sample')
 WITH CHECK(org_id=current_setting('app.tenant_id',true) AND current_setting('app.scope',true)='sample');
CREATE POLICY sampler_reads ON review_queue FOR SELECT USING(org_id=current_setting('app.tenant_id',true) AND current_setting('app.scope',true)='sample');
CREATE POLICY sampler_adds ON review_queue FOR INSERT WITH CHECK(org_id=current_setting('app.tenant_id',true) AND current_setting('app.scope',true)='sample' AND status='queued');
CREATE POLICY sampler_reads ON reviews FOR SELECT USING(org_id=current_setting('app.tenant_id',true) AND current_setting('app.scope',true)='sample');
CREATE POLICY after_the_finding ON reviews FOR UPDATE USING(org_id=current_setting('app.tenant_id',true) AND current_setting('app.scope',true)='sample')
 WITH CHECK(org_id=current_setting('app.tenant_id',true) AND current_setting('app.scope',true)='sample');
CREATE POLICY sampler ON runs FOR SELECT USING(org_id=current_setting('app.tenant_id',true) AND current_setting('app.scope',true)='sample');
CREATE POLICY clock ON review_samples FOR SELECT USING(current_setting('app.scope',true)='clock' AND status='working');
CREATE POLICY clock ON reviews FOR SELECT USING(current_setting('app.scope',true)='clock' AND (told_at IS NULL OR (clear IS NOT NULL AND judge_clear IS NULL)));

-- A reviewer sees the open rows of the queue. Behind one row they see the files and the lines of its one document, and only
-- while nobody has reviewed it. Their transactions name an item, and never a company.
CREATE POLICY reviewer ON review_queue FOR SELECT USING(current_setting('app.scope',true)='review'
 AND ((status='queued' AND current_setting('app.item',true) IN ('',id::text)) OR (id::text=current_setting('app.item',true) AND done_by=current_setting('app.actor',true))));
CREATE POLICY reviewer_is_done ON review_queue FOR UPDATE USING(current_setting('app.scope',true)='review' AND status='queued' AND id::text=current_setting('app.item',true))
 WITH CHECK(current_setting('app.scope',true)='review' AND status='done' AND id::text=current_setting('app.item',true) AND done_by=current_setting('app.actor',true));
CREATE POLICY reviewer_finds ON reviews FOR INSERT WITH CHECK(current_setting('app.scope',true)='review' AND id::text=current_setting('app.item',true)
 AND reviewer=current_setting('app.actor',true) AND told_at IS NULL AND judge_clear IS NULL
 AND EXISTS(SELECT FROM review_queue i WHERE i.id=reviews.id AND i.status='queued' AND (i.org_id,i.sample,i.document,i.random)=(reviews.org_id,reviews.sample,reviews.document,reviews.random)));
CREATE POLICY reviewer ON files FOR SELECT USING(current_setting('app.scope',true)='review'
 AND EXISTS(SELECT FROM review_queue i WHERE i.id::text=current_setting('app.item',true) AND i.status='queued' AND i.org_id=files.org_id AND i.document=files.document));
CREATE POLICY reviewer ON payment_lines FOR SELECT USING(current_setting('app.scope',true)='review'
 AND EXISTS(SELECT FROM review_queue i WHERE i.id::text=current_setting('app.item',true) AND i.status='queued' AND i.org_id=payment_lines.org_id AND i.document=payment_lines.document));

-- A company's manager sees what was found and how good the work is. Nobody at a company sees the queue.
CREATE POLICY company ON review_samples FOR SELECT USING(org_id=current_setting('app.tenant_id',true) AND current_setting('app.scope',true)='approvals');
CREATE POLICY company ON reviews FOR SELECT USING(org_id=current_setting('app.tenant_id',true) AND current_setting('app.scope',true)='approvals');

GRANT SELECT,INSERT ON review_samples,review_queue,reviews TO portal_runtime;
GRANT UPDATE(status,share,why,closed,random,by_risk) ON review_samples TO portal_runtime;
GRANT UPDATE(status,done_by) ON review_queue TO portal_runtime;
-- The finding itself never changes.
GRANT UPDATE(judge_clear,judged_by,told_at) ON reviews TO portal_runtime;
COMMIT;
