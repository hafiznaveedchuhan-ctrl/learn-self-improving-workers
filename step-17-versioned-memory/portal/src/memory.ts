import { firstMemory } from "../../shared/src/first-memory.ts";
import { hashOfManifest, Manifest, manifestOf, memoryProblems, SHARED, snapshotOf, type MemoryFile, type MemoryVersion, type Snapshot } from "../../shared/src/memory.ts";
import { forActor, forPublisher, type Actor, type Query } from "./db.ts";
import type { HostEvent, HostSession } from "./host.ts";
import { keepMemoryFile, keepScratch, memoryFileOf } from "./storage.ts";

// The memory service. Published versions are numbered, and none ever changes. A run gets the newest one when it starts.
// Its own notes and its flags are kept beside it, and nothing in this file turns them into a version.

interface VersionRow extends Record<string, unknown> {
  version: number;
  hash: string;
  manifest: Manifest;
}
const newest = async (q: Query, owner: string) => (await q<VersionRow>("SELECT version,hash,manifest FROM versions WHERE org_id=$1 ORDER BY version DESC LIMIT 1", [owner]))[0];

/** The version is not the next one: somebody else has published since the text was read. */
export class OldVersion extends Error {}
/**
 * Publishes these files as the version after `after`, for one company or for the shared layer. To take a lesson back,
 * publish the older files again: they get a new number, and the log keeps both.
 */
export async function publish(owner: string, after: number, files: MemoryFile[], { author, because }: { author: string; because: string }): Promise<MemoryVersion> {
  const problems = memoryProblems(files);
  if (problems.length > 0) throw new Error(`This memory can't be published: ${problems.join("; ")}.`);
  const manifest = await manifestOf(files);
  const next = { owner, version: after + 1, hash: await hashOfManifest(manifest) };
  try {
    await forPublisher(owner, async (q) => {
      // The row first. Until the commit it holds this number, so nobody else writes these objects, and the leftovers of a
      // try that was cut off are written over. A run sees the version only when all files are there.
      await q("INSERT INTO versions(version,author,because,hash,manifest) VALUES($1,$2,$3,$4,$5)", [next.version, author, because, next.hash, JSON.stringify(manifest)]);
      await Promise.all(files.map((f) => keepMemoryFile(owner, next.version, f.path, f.text, manifest[f.path]!)));
    });
  } catch (error) {
    if ((error as { code?: string }).code === "23505") throw new OldVersion(`Version ${next.version} of this memory is not the next one.`);
    throw error;
  }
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
  return (await Promise.all(rows.map((row, i) => row && load(owners[i]!, row)))).filter((s) => s !== undefined);
}

/** What the session read, from its own first event. Null when it has not started. */
export const memoryRead = (events: HostEvent[]): MemoryVersion[] | null => events.find((e) => e.type === "session.started")?.memory ?? null;

/** The flags of one session, in the transaction that writes its run's row. A flag that is there already stays as it is. */
export async function keepFlags(q: Query, run: string, sessionId: string, events: HostEvent[]): Promise<void> {
  for (const e of events) {
    if (e.type !== "gap.flagged") continue;
    await q("INSERT INTO flags(run,seq,session_id,document,kind,page,what,evidence,flagged_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT DO NOTHING", [run, e.seq, sessionId, e.document, e.kind, e.page, e.what, JSON.stringify(e.evidence), e.time]);
  }
}

/** A finished run's own notes, for the dream of step 18. They are never worth a run, so a failure is only logged. */
export async function keepNotes(owner: Actor, run: string, scratch: HostSession["scratch"]): Promise<void> {
  if (!scratch) return;
  await keepScratch(owner, run, scratch.text).catch((error: unknown) => console.error(JSON.stringify({ alarm: "scratch_not_kept", run, why: String(error) })));
}
