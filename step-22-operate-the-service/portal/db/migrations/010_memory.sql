-- Step 17: the published versions of each company's memory, and the gaps that its runs flagged. Run after 009, as the migration owner.
-- The files are in R2 (src/storage.ts). A row here says which version is there, and what its files must hash to.
BEGIN;
SET LOCAL search_path=portal,pg_catalog;
CREATE TABLE versions(
 -- A company, or 'stockroom' for the layer that every company reads.
 org_id text NOT NULL DEFAULT current_setting('app.tenant_id'),
 version integer NOT NULL CHECK(version>0),
 -- The person or the session that wrote it.
 author text NOT NULL CHECK(author<>''),
 because text NOT NULL CHECK(because<>''),
 hash text NOT NULL CHECK(hash ~ '^[0-9a-f]{64}$'),
 -- The hash of each file by its path.
 manifest jsonb NOT NULL,
 published_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(org_id,version));
CREATE TABLE flags(
 org_id text NOT NULL DEFAULT current_setting('app.tenant_id'),
 run uuid NOT NULL,
 -- The number of the event in its session, so a second reading of the session adds nothing.
 seq integer NOT NULL,
 session_id text NOT NULL,
 document text NOT NULL,
 kind text NOT NULL CHECK(kind IN ('missing','wrong')),
 -- The page that is wrong. Null when knowledge is missing.
 page text, what text NOT NULL, evidence jsonb NOT NULL,
 flagged_at timestamptz NOT NULL,
 PRIMARY KEY(run,seq), CHECK((kind='wrong')=(page IS NOT NULL)));
CREATE INDEX newest_flags ON flags(org_id,flagged_at DESC);
-- What a run read, as its own host reported it.
ALTER TABLE runs ADD COLUMN memory jsonb NOT NULL DEFAULT '[]';
ALTER TABLE versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE versions FORCE ROW LEVEL SECURITY;
ALTER TABLE flags ENABLE ROW LEVEL SECURITY;
ALTER TABLE flags FORCE ROW LEVEL SECURITY;
CREATE POLICY own_and_shared ON versions FOR SELECT USING(org_id IN (current_setting('app.tenant_id',true),'stockroom'));
-- A run's own transactions have the scope "own" or "budget", so they can't publish.
CREATE POLICY publish ON versions FOR INSERT WITH CHECK(org_id=current_setting('app.tenant_id',true) AND current_setting('app.scope',true)='publish');
CREATE POLICY company ON flags FOR SELECT USING(org_id=current_setting('app.tenant_id',true));
CREATE POLICY own_run ON flags FOR INSERT WITH CHECK(org_id=current_setting('app.tenant_id',true)
 AND EXISTS(SELECT FROM runs r WHERE r.id=run AND r.org_id=current_setting('app.tenant_id',true) AND r.user_id=current_setting('app.actor',true)));
-- No version is left out and none comes back, so the highest one is the current one.
CREATE FUNCTION next_version() RETURNS trigger LANGUAGE plpgsql SET search_path=portal,pg_catalog AS $$ BEGIN
 IF NEW.version<>(SELECT coalesce(max(version),0)+1 FROM versions WHERE org_id=NEW.org_id) THEN
 RAISE EXCEPTION 'version % is not the next one',NEW.version USING ERRCODE='unique_violation';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER next_version BEFORE INSERT ON versions FOR EACH ROW EXECUTE FUNCTION next_version();
-- Nothing changes or deletes a version or a flag.
GRANT SELECT,INSERT ON versions,flags TO portal_runtime;
GRANT UPDATE(memory) ON runs TO portal_runtime;
COMMIT;
