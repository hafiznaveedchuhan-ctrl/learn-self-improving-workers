-- Step 3: supplier documents for the AP desk. Suppliers, purchase orders and goods
-- receipts are already in 001. Run after it, as the migration owner.
BEGIN;
SET LOCAL search_path=inventory,pg_catalog;
-- One row per document a supplier sent, kept as the supplier wrote it: a credit is
-- a row too, with its own form title and a positive total. kind stays
-- 'unclassified' until somebody decides what the document is.
CREATE TABLE supplier_invoices(
 org_id text NOT NULL DEFAULT current_setting('app.tenant_id'), invoice text NOT NULL,
 supplier text NOT NULL, form text NOT NULL,
 kind text NOT NULL DEFAULT 'unclassified' CHECK(kind IN ('unclassified','invoice','credit')),
 -- No foreign key: a supplier may print an order number that does not exist.
 po text, invoice_date date NOT NULL, due_date date NOT NULL,
 status text NOT NULL DEFAULT 'open' CHECK(status IN ('open','paid')),
 total_paisa int NOT NULL CHECK(total_paisa>=0), note text NOT NULL DEFAULT '',
 PRIMARY KEY(org_id,invoice),FOREIGN KEY(org_id,supplier) REFERENCES suppliers);
-- No foreign key to products either: the line shows what the supplier billed.
CREATE TABLE supplier_invoice_lines(
 org_id text NOT NULL DEFAULT current_setting('app.tenant_id'), invoice text NOT NULL,
 line int NOT NULL CHECK(line>0), sku text NOT NULL, units int NOT NULL CHECK(units>0),
 price_paisa int NOT NULL CHECK(price_paisa>=0),
 PRIMARY KEY(org_id,invoice,line),FOREIGN KEY(org_id,invoice) REFERENCES supplier_invoices);
CREATE INDEX invoices_to_triage ON supplier_invoices(org_id,status,invoice);
DO $$ DECLARE t text; BEGIN
 FOREACH t IN ARRAY ARRAY['supplier_invoices','supplier_invoice_lines'] LOOP
 EXECUTE format('ALTER TABLE inventory.%I ENABLE ROW LEVEL SECURITY',t);
 EXECUTE format('ALTER TABLE inventory.%I FORCE ROW LEVEL SECURITY',t);
 EXECUTE format($sql$CREATE POLICY tenant ON inventory.%I USING(org_id=current_setting('app.tenant_id',true)) WITH CHECK(org_id=current_setting('app.tenant_id',true))$sql$,t);
 END LOOP;
END $$;
-- Read only: the connector can't change a supplier's document.
GRANT SELECT ON supplier_invoices,supplier_invoice_lines TO inventory_runtime;
COMMIT;
