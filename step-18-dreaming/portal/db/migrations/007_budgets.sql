-- Step 14: what each company's runs may cost in one month. Run after 006, as the migration owner.
BEGIN;
SET LOCAL search_path=portal,pg_catalog;
-- An operator writes these rows (npm run enroll). A company without one starts no run: nothing runs on Stockroom's own account.
CREATE TABLE company_budgets(
 org_id text PRIMARY KEY DEFAULT current_setting('app.tenant_id'),
 monthly_dollars numeric(10,2) NOT NULL CHECK(monthly_dollars>=0));
ALTER TABLE company_budgets ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_budgets FORCE ROW LEVEL SECURITY;
CREATE POLICY company ON company_budgets FOR SELECT USING(org_id=current_setting('app.tenant_id',true));
CREATE POLICY enroll ON company_budgets FOR INSERT WITH CHECK(org_id=current_setting('app.tenant_id',true));
CREATE POLICY enroll_again ON company_budgets FOR UPDATE USING(org_id=current_setting('app.tenant_id',true)) WITH CHECK(org_id=current_setting('app.tenant_id',true));
-- The most that this run may still cost. It counts in full until the run's real cost is known. Written once, with the run.
ALTER TABLE runs ADD COLUMN reserved numeric(12,6) NOT NULL DEFAULT 0 CHECK(reserved>=0);
CREATE INDEX runs_of_a_month ON runs(org_id,started_at);
-- The month's sum needs every run of the company. In the portal src/budget.ts alone has this scope, and it gives back sums only.
-- The operator's cost report (npm run cost) reads with it too.
CREATE POLICY budget ON runs FOR SELECT USING(org_id=current_setting('app.tenant_id',true) AND current_setting('app.scope',true)='budget');
-- The runtime reads a budget and can never change one.
GRANT SELECT ON company_budgets TO portal_runtime;
COMMIT;
