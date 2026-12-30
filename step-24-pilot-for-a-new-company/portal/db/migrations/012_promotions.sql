-- Step 19: the way of a candidate to a lesson. Run after 011, as the migration owner.
-- lessons says where each candidate stands, promotions keeps every stage's result, and lesson_answers holds what people said.
BEGIN;
SET LOCAL search_path=portal,pg_catalog;
CREATE TABLE lessons(
 id uuid PRIMARY KEY,
 -- The company whose dream proposed it, also when it would go to the shared layer.
 org_id text NOT NULL DEFAULT current_setting('app.tenant_id'),
 dream uuid NOT NULL, candidate text NOT NULL,
 -- The memory that it would change: this company's own, or the one that every company reads. Never another company's.
 layer text NOT NULL,
 kind text NOT NULL CHECK(kind IN ('tool','document','supplier','correction')),
 title text NOT NULL, action text NOT NULL CHECK(action IN ('add','change','remove')), page text, body text NOT NULL,
 -- The same change to the same page has the same one, whoever proposed it and when.
 fingerprint text NOT NULL,
 -- checking: evidence and policy. testing: waits for its regression run. waiting: for a person. approved: about to be published.
 -- policy: it is a rule of the company, and its manager gets it as one. developers: a change of a tool or a prompt, through git.
 status text NOT NULL DEFAULT 'checking' CHECK(status IN ('checking','testing','waiting','approved','published','refused','withdrawn','policy','developers')),
 -- Begins again when the memory or the policies under it have changed.
 round integer NOT NULL DEFAULT 1 CHECK(round>0),
 why text NOT NULL DEFAULT '',
 -- What the checks found, of this round.
 sessions integer, outside_text boolean, tier text CHECK(tier IN ('low','medium','high')), factors jsonb NOT NULL DEFAULT '{}',
 -- The version that it was made for, the hash of the files that were tried, and the policies that it was checked under.
 base integer, trial text, policies text,
 version integer, published_at timestamptz,
 -- One in a few of those that nobody approved. A person reads it afterwards.
 sampled boolean NOT NULL DEFAULT false,
 watching boolean NOT NULL DEFAULT false, alarm text NOT NULL DEFAULT '',
 created_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(org_id,dream,candidate),
 CONSTRAINT own_or_shared CHECK(layer=org_id OR (layer='stockroom' AND kind='tool')),
 -- Only a small addition to one company's memory, with no supplier behind it, can go without a person.
 CONSTRAINT low_is_small CHECK(tier IS DISTINCT FROM 'low' OR (layer=org_id AND outside_text IS FALSE AND action='add')),
 CONSTRAINT published_is_whole CHECK((status='published')<=(version IS NOT NULL AND published_at IS NOT NULL AND trial IS NOT NULL AND tier IS NOT NULL)));
CREATE UNIQUE INDEX one_at_a_time ON lessons(org_id,fingerprint) WHERE status IN ('checking','testing','waiting','approved','published','policy');
CREATE INDEX open_lessons ON lessons(status) WHERE status IN ('checking','testing','waiting','approved','published');

CREATE TABLE promotions(
 seq bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 org_id text NOT NULL DEFAULT current_setting('app.tenant_id'),
 lesson uuid NOT NULL REFERENCES lessons(id), candidate text NOT NULL, round integer NOT NULL,
 stage text NOT NULL CHECK(stage IN ('observation','candidate','evidence','validation','regression','approval','monitoring')),
 -- open: this stage can't say yet. again: it goes back to the checks.
 result text NOT NULL CHECK(result IN ('passed','failed','open','again')),
 evidence jsonb NOT NULL DEFAULT '{}',
 -- A person's id, or the part that decided.
 by text NOT NULL, at timestamptz NOT NULL DEFAULT now(),
 -- A step that runs twice writes one row.
 key text NOT NULL, UNIQUE(lesson,key));

CREATE TABLE lesson_answers(
 lesson uuid NOT NULL REFERENCES lessons(id),
 -- The memory that the person speaks for.
 layer text NOT NULL DEFAULT current_setting('app.tenant_id'),
 user_id text NOT NULL DEFAULT current_setting('app.actor'),
 -- What exactly was answered: the files that were tried, and the round whose checks and numbers the person saw.
 trial text NOT NULL, round integer NOT NULL,
 answer text NOT NULL CHECK(answer IN ('approve','reject','seen')), because text NOT NULL DEFAULT '',
 at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(lesson,round,user_id));

CREATE TABLE incidents(
 id uuid PRIMARY KEY, org_id text NOT NULL DEFAULT current_setting('app.tenant_id'),
 lesson uuid NOT NULL, title text NOT NULL,
 -- Every run that read one of these versions of this memory is in the report.
 layer text NOT NULL, first_version integer NOT NULL, last_version integer NOT NULL,
 cause text NOT NULL, opened_by text NOT NULL, opened_at timestamptz NOT NULL DEFAULT now(),
 corrected text NOT NULL DEFAULT '', closed_by text, closed_at timestamptz,
 UNIQUE(org_id,lesson,last_version), CHECK((closed_at IS NULL)=(closed_by IS NULL)));

-- Where a version comes from. A lesson's version names it, and a rollback names the version that it brings back.
ALTER TABLE versions ADD COLUMN lesson uuid, ADD COLUMN brings_back integer, ADD CONSTRAINT one_origin CHECK(lesson IS NULL OR brings_back IS NULL);

DO $$ DECLARE t text; BEGIN
 FOREACH t IN ARRAY ARRAY['lessons','promotions','lesson_answers','incidents'] LOOP
 EXECUTE format('ALTER TABLE portal.%I ENABLE ROW LEVEL SECURITY',t);
 EXECUTE format('ALTER TABLE portal.%I FORCE ROW LEVEL SECURITY',t);
 END LOOP;
END $$;
-- The protocol's own scope writes, for one company. A run's scopes see nothing of this.
CREATE POLICY protocol ON lessons USING(org_id=current_setting('app.tenant_id',true) AND current_setting('app.scope',true)='promote') WITH CHECK(org_id=current_setting('app.tenant_id',true) AND current_setting('app.scope',true)='promote');
CREATE POLICY protocol_reads ON promotions FOR SELECT USING(org_id=current_setting('app.tenant_id',true) AND current_setting('app.scope',true) IN ('promote','approvals'));
CREATE POLICY protocol_adds ON promotions FOR INSERT WITH CHECK(org_id=current_setting('app.tenant_id',true) AND current_setting('app.scope',true)='promote'
 AND EXISTS(SELECT FROM lessons l WHERE l.id=lesson AND l.org_id=promotions.org_id));
-- A company's managers see its candidates. Stockroom's owner has the tenant 'stockroom', and sees those for the shared layer.
CREATE POLICY company ON lessons FOR SELECT USING(org_id=current_setting('app.tenant_id',true) AND current_setting('app.scope',true)='approvals');
CREATE POLICY the_layer ON lessons FOR SELECT USING(layer=current_setting('app.tenant_id',true) AND current_setting('app.scope',true) IN ('approvals','publish'));
CREATE POLICY clock ON lessons FOR SELECT USING(current_setting('app.scope',true)='clock' AND status IN ('checking','testing','waiting','approved','published'));
-- Only a signed-in person's own answer, for their own memory, to exactly what waits there now.
CREATE POLICY own_answer ON lesson_answers FOR INSERT WITH CHECK(layer=current_setting('app.tenant_id',true) AND user_id=current_setting('app.actor',true)
 AND current_setting('app.scope',true)='approvals' AND user_id NOT IN ('service','')
 AND EXISTS(SELECT FROM lessons l WHERE l.id=lesson AND l.layer=lesson_answers.layer AND l.trial=lesson_answers.trial AND l.round=lesson_answers.round AND l.status=CASE answer WHEN 'seen' THEN 'published' ELSE 'waiting' END));
CREATE POLICY the_layer ON lesson_answers FOR SELECT USING(layer=current_setting('app.tenant_id',true) AND current_setting('app.scope',true) IN ('approvals','publish'));
CREATE POLICY protocol ON lesson_answers FOR SELECT USING(current_setting('app.scope',true)='promote' AND EXISTS(SELECT FROM lessons l WHERE l.id=lesson AND l.org_id=current_setting('app.tenant_id',true)));
CREATE POLICY company ON incidents FOR SELECT USING(org_id=current_setting('app.tenant_id',true) AND current_setting('app.scope',true) IN ('promote','approvals'));
CREATE POLICY opens ON incidents FOR INSERT WITH CHECK(org_id=current_setting('app.tenant_id',true) AND current_setting('app.scope',true)='promote');
CREATE POLICY closes ON incidents FOR UPDATE USING(org_id=current_setting('app.tenant_id',true) AND current_setting('app.scope',true)='approvals' AND closed_at IS NULL)
 WITH CHECK(org_id=current_setting('app.tenant_id',true) AND closed_by=current_setting('app.actor',true) AND closed_by<>'service');
-- The report after a rollback and the monitor see every run of the one company, open ones too.
CREATE POLICY protocol ON runs FOR SELECT USING(org_id=current_setting('app.tenant_id',true) AND current_setting('app.scope',true)='promote');

-- Postgres asks too: a lesson's version holds what was tried on the version before it, and a person of this memory has said yes
-- to it. Only the low tier needs none.
CREATE FUNCTION lesson_may_be_published() RETURNS trigger LANGUAGE plpgsql SET search_path=portal,pg_catalog AS $$ BEGIN
 IF NEW.lesson IS NOT NULL AND NOT EXISTS(SELECT FROM lessons l WHERE l.id=NEW.lesson AND l.layer=NEW.org_id AND l.status='approved' AND l.trial=NEW.hash AND l.base=NEW.version-1
  AND (l.tier='low' OR EXISTS(SELECT FROM lesson_answers a WHERE a.lesson=l.id AND a.layer=l.layer AND a.trial=l.trial AND a.round=l.round AND a.answer='approve'))) THEN
  RAISE EXCEPTION 'nobody has approved this lesson as it stands here' USING ERRCODE='insufficient_privilege';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER lesson_may_be_published BEFORE INSERT ON versions FOR EACH ROW EXECUTE FUNCTION lesson_may_be_published();
CREATE FUNCTION lesson_goes_on() RETURNS trigger LANGUAGE plpgsql SET search_path=portal,pg_catalog AS $$ BEGIN
 IF NEW.status<>OLD.status AND (OLD.status,NEW.status) NOT IN (
  ('checking','testing'),('checking','refused'),('checking','policy'),('checking','developers'),('testing','waiting'),('testing','approved'),('testing','refused'),('testing','checking'),
  ('waiting','approved'),('waiting','refused'),('waiting','checking'),('approved','published'),('approved','checking'),('published','withdrawn'),('published','checking')) THEN
  RAISE EXCEPTION 'a lesson does not go from % to %',OLD.status,NEW.status USING ERRCODE='insufficient_privilege';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER lesson_goes_on BEFORE UPDATE ON lessons FOR EACH ROW EXECUTE FUNCTION lesson_goes_on();
GRANT SELECT,INSERT ON lessons,promotions,lesson_answers,incidents TO portal_runtime;
GRANT UPDATE(status,round,why,sessions,outside_text,tier,factors,base,trial,policies,version,published_at,sampled,watching,alarm) ON lessons TO portal_runtime;
GRANT UPDATE(corrected,closed_by,closed_at) ON incidents TO portal_runtime;
COMMIT;
