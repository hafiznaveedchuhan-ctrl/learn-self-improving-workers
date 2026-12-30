-- Step 23: a disputed invoice waits in the same queue of Stockroom's reviewers. Run after 015, as the migration owner.
-- The dispute itself, its answer and its credit belong to the action layer. Here is only the work that it makes.
BEGIN;
SET LOCAL search_path=portal,pg_catalog;
-- The company asked for this one, so it belongs to no week, and it says nothing about all closed invoices.
ALTER TABLE review_queue ALTER COLUMN sample DROP NOT NULL,
 ADD CONSTRAINT drawn_or_disputed CHECK((sample IS NULL)=('disputed'=ANY(risks)) AND NOT (sample IS NULL AND random));
ALTER TABLE reviews ALTER COLUMN sample DROP NOT NULL, ADD CONSTRAINT a_dispute_is_no_lot CHECK(sample IS NOT NULL OR NOT random);
-- As before, and an empty sample is compared too.
DROP POLICY reviewer_finds ON reviews;
CREATE POLICY reviewer_finds ON reviews FOR INSERT WITH CHECK(current_setting('app.scope',true)='review' AND id::text=current_setting('app.item',true)
 AND reviewer=current_setting('app.actor',true) AND told_at IS NULL AND judge_clear IS NULL
 AND EXISTS(SELECT FROM review_queue i WHERE i.id=reviews.id AND i.status='queued' AND i.sample IS NOT DISTINCT FROM reviews.sample AND (i.org_id,i.document,i.random)=(reviews.org_id,reviews.document,reviews.random)));
COMMIT;
