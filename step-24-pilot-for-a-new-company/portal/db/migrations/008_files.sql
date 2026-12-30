-- Step 15: the invoice files of each company, from the first look to the record. Run after 007, as the migration owner.
-- The originals are in R2. A row says what was read, what a person must confirm, and what it cost.
BEGIN;
SET LOCAL search_path=portal,pg_catalog;
CREATE TABLE files(
 org_id text NOT NULL DEFAULT current_setting('app.tenant_id'),
 id uuid PRIMARY KEY,
 sha256 text NOT NULL CHECK(sha256 ~ '^[0-9a-f]{64}$'),
 name text NOT NULL CHECK(length(name) BETWEEN 1 AND 100),
 type text NOT NULL CHECK(type IN ('application/pdf','image/png','image/jpeg')),
 bytes integer NOT NULL CHECK(bytes>0),
 source text NOT NULL CHECK(source IN ('upload','email')),
 -- The person who uploaded it, or the proved sender of the email.
 sent_by text NOT NULL,
 -- waiting: nobody has read it. reading: a run has claimed it. read: saved, and not in the records yet. unsure: a person must confirm fields.
 status text NOT NULL DEFAULT 'waiting' CHECK(status IN ('waiting','reading','read','unsure','recorded','second_copy','refused','aside')),
 tries integer NOT NULL DEFAULT 0,
 claimed_by uuid,
 read_at timestamptz,
 -- The model and the versions that read it.
 read_by text,
 reading jsonb,
 answers jsonb NOT NULL DEFAULT '{}',
 open jsonb NOT NULL DEFAULT '[]',
 why text NOT NULL DEFAULT '',
 document text,
 dollars numeric(12,6) NOT NULL DEFAULT 0 CHECK(dollars>=0),
 -- The most that a reading at work may still cost.
 reserved numeric(12,6) NOT NULL DEFAULT 0 CHECK(reserved>=0),
 -- What the model calls of all tries reported. A try without an answer adds nothing here, and its whole reserve to dollars.
 requests integer NOT NULL DEFAULT 0 CHECK(requests>=0),
 input_tokens integer NOT NULL DEFAULT 0 CHECK(input_tokens>=0),
 output_tokens integer NOT NULL DEFAULT 0 CHECK(output_tokens>=0),
 created_at timestamptz NOT NULL DEFAULT now(),
 -- The same bytes at one company are one file. At another company they are another file.
 UNIQUE(org_id,sha256),
 CONSTRAINT read_before_use CHECK(status NOT IN ('read','unsure','recorded','second_copy') OR reading IS NOT NULL));
CREATE INDEX files_of_a_month ON files(org_id,read_at);
ALTER TABLE files ENABLE ROW LEVEL SECURITY;
ALTER TABLE files FORCE ROW LEVEL SECURITY;
-- Every member of a company sees its files, as they see its cases. Nobody sees another company's.
CREATE POLICY company ON files FOR SELECT USING(org_id=current_setting('app.tenant_id',true));
CREATE POLICY company_new ON files FOR INSERT WITH CHECK(org_id=current_setting('app.tenant_id',true) AND status='waiting');
CREATE POLICY company_goes_on ON files FOR UPDATE USING(org_id=current_setting('app.tenant_id',true)) WITH CHECK(org_id=current_setting('app.tenant_id',true));
GRANT SELECT,INSERT ON files TO portal_runtime;
-- What a file is, and who sent it, never changes. Nothing is deleted.
GRANT UPDATE(status,tries,claimed_by,read_at,read_by,reading,answers,open,why,document,dollars,reserved,requests,input_tokens,output_tokens) ON files TO portal_runtime;
COMMIT;
