-- Step 15: an invoice that arrived as a file becomes a record here, and nowhere else. Run after 002, as the migration owner.
BEGIN;
-- The action layer adds a document. It can't change one, and it can't delete one.
GRANT INSERT ON inventory.supplier_invoices,inventory.supplier_invoice_lines TO actions_runtime;
GRANT SELECT ON inventory.suppliers TO actions_runtime;
-- Restrictive: it stands beside the company's own policy. A new document is always open, and nobody has classified it.
CREATE POLICY new_is_open ON inventory.supplier_invoices AS RESTRICTIVE FOR INSERT TO actions_runtime WITH CHECK(status='open' AND kind='unclassified');
COMMIT;
