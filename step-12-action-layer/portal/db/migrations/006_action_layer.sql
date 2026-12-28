-- Step 12: the action layer keeps every answer of a manager. A payment run asks it, and ends. Run after 005, as the migration owner.
BEGIN;
SET LOCAL search_path=portal,pg_catalog;
DROP TRIGGER answer ON payment_runs;
DROP TRIGGER answer ON payment_lines;
DROP TRIGGER as_shown ON payment_lines;
DROP FUNCTION only_a_manager_answers();
DROP FUNCTION proposed_stays_as_shown();
DROP POLICY answers ON payment_runs;
DROP POLICY newer ON payment_runs;
DROP POLICY own_new ON payment_runs;
DROP POLICY clock ON payment_runs;
DROP POLICY own_new ON payment_lines;
DROP POLICY own ON payment_lines;
DROP INDEX one_proposal;
-- What waited for an answer in the old way is asked for again by the next payment run.
UPDATE payment_runs SET status='ended',stop_reason='not_answered',why='Step 12 moved the answers to the action layer. The next payment run asks again.' WHERE status IN ('proposed','answered','replaced');
ALTER TABLE payment_runs DROP CONSTRAINT payment_runs_status_check, DROP COLUMN answered_by, DROP COLUMN because,
 ADD CONSTRAINT payment_runs_status_check CHECK(status IN ('working','ended'));
ALTER TABLE payment_lines DROP CONSTRAINT only_matches_are_proposed, DROP CONSTRAINT only_proposals_get_answers, DROP CONSTRAINT only_approved_is_recorded,
 DROP COLUMN proposed, DROP COLUMN answer, DROP COLUMN outcome,
 -- What the action layer said when the run asked for this match. It is a note of that moment: the action layer knows the state of today.
 ADD COLUMN asked text CHECK(asked IN ('waiting','rejected','refused','done','confirmed')),
 -- A match counts only when code has confirmed it, and only a match is asked for.
 ADD CONSTRAINT code_confirms_matches CHECK(result IS NULL OR (result->>'decision'='match')=(rule IS NOT NULL)),
 ADD CONSTRAINT only_matches_are_asked CHECK(asked IS NULL OR rule IS NOT NULL);
CREATE POLICY clock ON payment_runs FOR SELECT USING(current_setting('app.scope',true)='clock' AND status='working');
CREATE POLICY own_new ON payment_runs FOR INSERT WITH CHECK(org_id=current_setting('app.tenant_id',true) AND user_id=current_setting('app.actor',true) AND status='working');
CREATE POLICY own_new ON payment_lines FOR INSERT WITH CHECK(org_id=current_setting('app.tenant_id',true) AND asked IS NULL
 AND EXISTS(SELECT FROM payment_runs r WHERE r.id=payment_run AND r.user_id=current_setting('app.actor',true)));
CREATE POLICY own ON payment_lines FOR UPDATE USING(org_id=current_setting('app.tenant_id',true)
 AND EXISTS(SELECT FROM payment_runs r WHERE r.id=payment_run AND r.user_id=current_setting('app.actor',true)));
GRANT UPDATE(asked) ON payment_lines TO portal_runtime;
COMMIT;
