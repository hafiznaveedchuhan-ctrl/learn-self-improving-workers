-- The first policies of the two companies. A change is a new migration, so git shows who changed a rule and when.
-- Claude's working default, not yet decided by me: this is step 12's design call.
BEGIN;
INSERT INTO actions.ap_policies(org_id,id,rule,action,supplier,from_paisa,approvers,note)
SELECT org, v.* FROM (VALUES ('org_karachi_foods'),('org_lahore_traders')) o(org), (VALUES
 ('pay-1','approvals','mark_ready_to_pay',NULL,0,1,'Every payment needs one manager.'),
 ('pay-2','approvals','mark_ready_to_pay',NULL,1000000000,2,'From PKR 10,000,000 for one supplier in 7 days, two managers.'),
 ('credit-1','approvals','apply_supplier_credit',NULL,0,1,'Every credit needs one manager, however small.'),
 ('over-order','over_order',NULL,NULL,0,NULL,'A bill may not be over its order.')
) v(id,rule,action,supplier,from_paisa,approvers,note);
COMMIT;
