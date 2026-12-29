-- Step 13: a supplier's words may only be where they are marked as such. Run after 002, as the migration owner.
-- The worker reads numbers and product codes outside the marked block, so a sentence must not fit in one.
-- Whoever loads a document (step 15 reads PDFs) must put anything else in note, or keep the document for a person.
BEGIN;
SET LOCAL search_path=inventory,pg_catalog;
ALTER TABLE supplier_invoices
 ADD CONSTRAINT codes_are_codes CHECK(invoice ~ '^[A-Za-z0-9._-]{1,40}$' AND (po IS NULL OR po ~ '^[A-Za-z0-9._-]{1,40}$')),
 -- A title, and never an address: a person reads it on the approvals page.
 ADD CONSTRAINT form_is_a_title CHECK(length(form) BETWEEN 1 AND 60 AND form !~ '[[:cntrl:]@<>]|://|[.][A-Za-z]'),
 ADD CONSTRAINT note_has_a_length CHECK(length(note)<=2000);
ALTER TABLE supplier_invoice_lines
 ADD CONSTRAINT sku_is_a_code CHECK(sku ~ '^[A-Za-z0-9._-]{1,40}$');
COMMIT;
