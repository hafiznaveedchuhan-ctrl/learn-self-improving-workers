import { firstMemory } from "../../shared/src/first-memory.ts";
import { hashOfManifest, Manifest, manifestOf, memoryProblems, SHARED, snapshotOf, type MemoryFile, type MemoryVersion, type Snapshot } from "../../shared/src/memory.ts";
import { forActor, forPublisher, SERVICE, type Actor, type Query } from "./db.ts";
import type { HostEvent, HostSession } from "./host.ts";
import { queueEvent, rememberEvent } from "./queue.ts";
import { keepMemoryFile, keepScratch, memoryFileOf } from "./storage.ts";

// The memory service. Published versions are numbered, and none ever changes. A run gets the newest one when it starts.
// Its own notes and its flags are kept beside it, and nothing in this file turns them into a version.

interface VersionRow extends Record<string, unknown> {
  version: number;
  hash: string;
  manifest: Manifest;
}
const newest = async (q: Query, owner: string) => (await q<VersionRow>("SELECT version,hash,manifest FROM versions WHERE org_id=$1 ORDER BY version DESC LIMIT 1", [owner]))[0];

interface Origin {
  author: string;
  because: string;
  /** The approved lesson that this version adds. Postgres refuses it when nobody has said yes to exactly these files. */
  lesson?: string;
  /** The older version whose files these are. */
  bringsBack?: number;
}
/** The version is not the next one: somebody else has published since the text was read. */
export class OldVersion extends Error {}
/**
 * Publishes these files as the version after `after`, for one company or for the shared layer. To take a lesson back,
 * publish the older files again: they get a new number, and the log keeps both.
 */
export async function publish(owner: string, after: number, files: MemoryFile[], { author, because, lesson, bringsBack }: Origin): Promise<MemoryVersion> {
  const problems = memoryProblems(files);
  if (problems.length > 0) throw new Error(`This memory can't be published: ${problems.join("; ")}.`);
  const manifest = await manifestOf(files);
  const next = { owner, version: after + 1, hash: await hashOfManifest(manifest) };
  try {
    await forPublisher(owner, async (q) => {
      // The row first. Until the commit it holds this number, so nobody else writes these objects, and the leftovers of a
      // try that was cut off are written over. A run sees the version only when all files are there.
      await q("INSERT INTO versions(version,author,because,hash,manifest,lesson,brings_back) VALUES($1,$2,$3,$4,$5,$6,$7)", [next.version, author, because, next.hash, JSON.stringify(manifest), lesson ?? null, bringsBack ?? null]);
      await Promise.all(files.map((f) => keepMemoryFile(owner, next.version, f.path, f.text, manifest[f.path]!)));
    });
  } catch (error) {
    if ((error as { code?: string }).code === "23505") throw new OldVersion(`Version ${next.version} of this memory is not the next one.`);
    throw error;
  }
  return next;
}

/**
 * Takes a memory back to an older version: its files are published again under the next number. After a company's own, a
 * dream looks at what happened, so it is asked for here. The shared layer belongs to no company, so no dream follows it.
 */
export async function rollBack(orgId: string, to: number, by: { author: string; because: string }): Promise<MemoryVersion> {
  const actor = { orgId, userId: SERVICE };
  const { now, old } = await forActor(actor, async (q) => ({ now: await newest(q, orgId), old: (await q<VersionRow>("SELECT version,hash,manifest FROM versions WHERE org_id=$1 AND version=$2", [orgId, to]))[0] }));
  if (!now || !old || old.version >= now.version) throw new Error(`There is no version ${to} to go back to.`);
  const files = await load(orgId, old);
  if (!files) throw new Error(`The files of version ${to} are not what was published.`);
  const next = await publish(orgId, now.version, files.files, { ...by, bringsBack: to });
  if (orgId === SHARED) return next;
  // When this is lost, the weekly dream still reads the same days.
  const [key, requestId] = [`dream:after-version-${next.version}`, crypto.randomUUID()];
  if (await rememberEvent(actor, { key, trigger: `after a rollback to version ${to}`, requestId })) await queueEvent(actor, key, requestId);
  return next;
}

/** One layer's newest version. Undefined when its files are not what was published. */
async function load(owner: string, row: VersionRow): Promise<Snapshot | undefined> {
  const said = (why: string) => void console.error(JSON.stringify({ alarm: "memory_not_mounted", owner, version: row.version, why }));
  try {
    const texts = await Promise.all(Object.keys(Manifest.parse(row.manifest)).map(async (path) => ({ path, text: await memoryFileOf(owner, row.version, path) })));
    const files = texts.flatMap(({ path, text }) => (text === undefined ? [] : [{ path, text }]));
    const snapshot = await snapshotOf(owner, row.version, files);
    if (snapshot.hash !== row.hash) return said("its files are not the ones that were published");
    const problems = memoryProblems(files);
    return problems.length > 0 ? said(problems.join("; ")) : snapshot;
  } catch (error) {
    return said(error instanceof Error ? error.message : String(error));
  }
}

/**
 * What a new run of this company reads: Stockroom's shared layer and its own. The work must be right without memory, so
 * a layer that can't be read is left out, and the run goes on. Only the database, which every run needs, can stop it.
 */
export async function memoryFor(actor: Actor): Promise<Snapshot[]> {
  const { owners, rows } = await beginMemory(actor);
  return (await Promise.all(rows.map((row, i) => row && load(owners[i]!, row)))).filter((s) => s !== undefined);
}
/** Publishes version 1 where there is none. The clock calls it too, so a new company has its memory before its first run. */
export async function beginMemory(actor: Actor): Promise<{ owners: string[]; rows: (VersionRow | undefined)[] }> {
  const owners = [SHARED, actor.orgId];
  const read = () => forActor(actor, async (q) => [await newest(q, SHARED), await newest(q, actor.orgId)]);
  let rows = await read();
  if (rows.some((row) => !row)) {
    for (const [i, owner] of owners.entries()) {
      if (rows[i]) continue;
      // Two first runs at the same moment: one publishes, and the other one finds it.
      await publish(owner, 0, firstMemory(owner), { author: SHARED, because: "The first version, without a lesson." }).catch((error: unknown) => {
        if (!(error instanceof OldVersion)) throw error;
      });
    }
    rows = await read();
  }
  return { owners, rows };
}

/** One memory as it is published now. Undefined when it has no version yet, or when its files are not what was published. */
export async function currentMemory(owner: string): Promise<Snapshot | undefined> {
  const row = await forActor({ orgId: owner, userId: SERVICE }, (q) => newest(q, owner));
  return row && load(owner, row);
}
/** Where the newest version of a memory comes from. */
export const newestOrigin = async (owner: string): Promise<{ version: number; brings_back: number | null } | undefined> =>
  (await forActor({ orgId: owner, userId: SERVICE }, (q) => q<{ version: number; brings_back: number | null }>("SELECT version,brings_back FROM versions WHERE org_id=$1 ORDER BY version DESC LIMIT 1", [owner])))[0];
/** Whether exactly this version holds the lesson. An older one may too: a lesson can be published, begin again, and be published anew. */
export const isPublishedAs = async (owner: string, version: number, lesson: string): Promise<boolean> =>
  (await forActor({ orgId: owner, userId: SERVICE }, (q) => q("SELECT 1 FROM versions WHERE org_id=$1 AND version=$2 AND lesson=$3", [owner, version, lesson]))).length > 0;
/** One older version with its files, for a page that shows what a lesson changes. Undefined when it is not what was published. */
export async function memoryAt(owner: string, version: number): Promise<Snapshot | undefined> {
  const [row] = await forActor({ orgId: owner, userId: SERVICE }, (q) => q<VersionRow>("SELECT version,hash,manifest FROM versions WHERE org_id=$1 AND version=$2", [owner, version]));
  return row && load(owner, row);
}
/** The hash that one page had in a version. Undefined when that version did not have the page. */
export const pageHashAt = async (owner: string, version: number, page: string): Promise<string | undefined> =>
  (await forActor({ orgId: owner, userId: SERVICE }, (q) => q<Pick<VersionRow, "manifest">>("SELECT manifest FROM versions WHERE org_id=$1 AND version=$2", [owner, version])))[0]?.manifest[page];

/** What the session read, from its own first event. Null when it has not started. */
export const memoryRead = (events: HostEvent[]): MemoryVersion[] | null => events.find((e) => e.type === "session.started")?.memory ?? null;

/** The flags of one session, in the transaction that writes its run's row. A flag that is there already stays as it is. */
export async function keepFlags(q: Query, run: string, sessionId: string, events: HostEvent[]): Promise<void> {
  for (const e of events) {
    if (e.type !== "gap.flagged") continue;
    await q("INSERT INTO flags(run,seq,session_id,document,kind,page,what,evidence,flagged_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT DO NOTHING", [run, e.seq, sessionId, e.document, e.kind, e.page, e.what, JSON.stringify(e.evidence), e.time]);
  }
}

/** How often runs of this company said since then that the page is wrong. A flag names the page with its layer. */
export const wrongFlags = async (q: Query, orgId: string, owner: string, page: string, since: Date): Promise<number> =>
  (await q<{ n: number }>("SELECT count(*)::int AS n FROM flags WHERE org_id=$1 AND kind='wrong' AND page=$2 AND flagged_at>=$3", [orgId, `${owner === SHARED ? "stockroom" : "company"}/${page}`, since]))[0]!.n;

/** What these runs flagged, in the order it happened. */
export const flagsOf = (q: Query, orgId: string, runs: string[]) =>
  q<{ session: string; document: string; kind: string; page: string | null; what: string }>("SELECT session_id AS session,document,kind,page,what FROM flags WHERE org_id=$1 AND run=ANY($2) ORDER BY flagged_at,seq LIMIT 500", [orgId, runs]);

/** A finished run's own notes. They stand in its transcript too, so the dream reads them there. They are never worth a run, so a failure is only logged. */
export async function keepNotes(owner: Actor, run: string, scratch: HostSession["scratch"]): Promise<void> {
  if (!scratch) return;
  await keepScratch(owner, run, scratch.text).catch((error: unknown) => console.error(JSON.stringify({ alarm: "scratch_not_kept", run, why: String(error) })));
}
/** For each memory that this company reads, the first version of a lesson that is not older than this. */
export const newLessonsIn = (q: Query, orgId: string, days: number) =>
  q<{ owner: string; version: number }>("SELECT org_id AS owner,min(version) AS version FROM versions WHERE org_id IN ($1,$2) AND lesson IS NOT NULL AND published_at>now()-make_interval(days=>$3) GROUP BY org_id", [orgId, SHARED, days]);
