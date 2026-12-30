-- Step 19: an action that takes an earlier one back. The ledger only grows, so a wrong credit is not deleted: a second entry
-- reverses it, asked for and approved like any other. Run after 003, as the migration owner.
BEGIN;
SET LOCAL search_path=actions,pg_catalog;
ALTER TABLE ap_policies DROP CONSTRAINT ap_policies_action_check;
ALTER TABLE ap_policies ADD CONSTRAINT ap_policies_action_check CHECK(action IN ('mark_ready_to_pay','apply_supplier_credit','withdraw_payment_mark','reverse_supplier_credit'));
ALTER TABLE actions DROP CONSTRAINT actions_kind_check;
ALTER TABLE actions ADD CONSTRAINT actions_kind_check CHECK(kind IN ('mark_ready_to_pay','apply_supplier_credit','withdraw_payment_mark','reverse_supplier_credit'));
-- What a correction takes back. Nothing else has one.
ALTER TABLE actions ADD COLUMN corrects uuid;
ALTER TABLE actions ADD CONSTRAINT corrects_one_action FOREIGN KEY(org_id,corrects) REFERENCES actions(org_id,id);
ALTER TABLE actions ADD CONSTRAINT only_a_correction_corrects CHECK((kind IN ('withdraw_payment_mark','reverse_supplier_credit'))=(corrects IS NOT NULL));
-- No company can let a correction through without a person.
ALTER TABLE ap_policies ADD CONSTRAINT corrections_need_a_person CHECK(NOT (rule='approvals' AND action IN ('withdraw_payment_mark','reverse_supplier_credit') AND approvers=0));
ALTER TABLE actions ADD CONSTRAINT corrections_wait CHECK(corrects IS NULL OR needs>0);
CREATE INDEX actions_by_run ON actions(org_id,run);
-- Claude's working default, not yet decided by me.
INSERT INTO ap_policies(org_id,id,rule,action,supplier,from_paisa,approvers,note)
SELECT org, v.* FROM (VALUES ('org_karachi_foods'),('org_lahore_traders')) o(org), (VALUES
 ('withdraw-1','approvals','withdraw_payment_mark',NULL::text,0,1,'Taking back a payment mark needs one manager.'),
 ('reverse-1','approvals','reverse_supplier_credit',NULL,0,1,'Reversing a credit needs one manager.')
) v(id,rule,action,supplier,from_paisa,approvers,note);
COMMIT;
