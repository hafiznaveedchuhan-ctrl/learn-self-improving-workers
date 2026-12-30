import type { Answers, OpenField, Reading } from "../../shared/src/extracted.ts";
import type { FileType } from "../../shared/src/file-type.ts";
import type { Who } from "./auth.ts";
import { withBudget } from "./budget.ts";
import { MOST_FILES_A_RUN, MOST_TRIES, READING_DOLLARS } from "./config.ts";
import { forActor, type Actor, type Query } from "./db.ts";

// The rows of a company's invoice files. Each change says which state it expects, so a step that runs twice changes nothing the second time.

export type FileStatus = "waiting" | "reading" | "read" | "unsure" | "recorded" | "second_copy" | "refused" | "aside";
export interface FileRow extends Record<string, unknown> {
  id: string;
  sha256: string;
  name: string;
  type: FileType;
  source: "upload" | "email";
  sent_by: string;
  status: FileStatus;
  tries: number;
  reading: Reading | null;
  answers: Answers;
  open: OpenField[];
  why: string;
  document: string | null;
  dollars: number;
  created_at: Date;
}
const COLUMNS = "id,sha256,name,type,source,sent_by,status,tries,reading,answers,open,why,document,dollars::float8 AS dollars,created_at";
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
/** A run that claimed a file and has said nothing for this long is dead. */
const STALE = "read_at<now()-interval '15 minutes'";

/** One file of this company. Another company's is undefined, as if it did not exist. */
export const fileOf = async (actor: Actor, id: string): Promise<FileRow | undefined> =>
  UUID.test(id) ? (await forActor(actor, (q) => q<FileRow>(`SELECT ${COLUMNS} FROM files WHERE id=$1 AND org_id=$2`, [id, actor.orgId])))[0] : undefined;
export const listFiles = (actor: Actor) => forActor(actor, (q) => q<FileRow>(`SELECT ${COLUMNS} FROM files WHERE org_id=$1 ORDER BY (status='unsure') DESC,created_at DESC LIMIT 50`, [actor.orgId]));

export type NewFile = Pick<FileRow, "sha256" | "name" | "type" | "source" | "sent_by"> & { bytes: number };
/** The row of this file, and whether it is new. The same bytes always find the same row. */
export async function addFile(actor: Actor, file: NewFile): Promise<{ file: FileRow; added: boolean }> {
  return forActor(actor, async (q) => {
    const [added] = await q<FileRow>(`INSERT INTO files(id,sha256,name,type,bytes,source,sent_by) VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING RETURNING ${COLUMNS}`, [crypto.randomUUID(), file.sha256, file.name, file.type, file.bytes, file.source, file.sent_by]);
    const [row] = added ? [added] : await q<FileRow>(`SELECT ${COLUMNS} FROM files WHERE org_id=$1 AND sha256=$2`, [actor.orgId, file.sha256]);
    return { file: row!, added: added !== undefined };
  });
}

/** What a payment run looks at first: files that nobody has read, and readings that never reached the records. */
export const filesToRead = async (actor: Actor): Promise<string[]> =>
  (await forActor(actor, (q) => q<{ id: string }>(`SELECT id FROM files WHERE org_id=$1 AND (status IN ('waiting','read') OR status='reading' AND ${STALE}) ORDER BY created_at LIMIT $2`, [actor.orgId, MOST_FILES_A_RUN]))).map((f) => f.id);

/**
 * Takes one file for this run and sets the cost of a reading aside. Undefined when there is nothing to read: it was read
 * already, another run has it, the month's budget is used up, or it has failed too often.
 */
export async function claimFile(actor: Actor, id: string, run: string): Promise<FileRow | undefined> {
  return withBudget(actor, READING_DOLLARS, async (q, refused) => {
    const [file] = await q<FileRow>(`SELECT ${COLUMNS} FROM files WHERE id=$1 AND org_id=$2 AND (status='waiting' OR status='reading' AND (claimed_by=$3 OR ${STALE})) FOR UPDATE`, [id, actor.orgId, run]);
    if (!file) return undefined;
    // What a cut-off try has cost is not known, so all that it had set aside counts as spent.
    const lost = "dollars=dollars+reserved,reserved=0";
    if (file.tries >= MOST_TRIES) return void (await q(`UPDATE files SET status='refused',why=$2,${lost} WHERE id=$1`, [id, `It could not be read in ${MOST_TRIES} tries. ${file.why}`.trim()]));
    if (refused) return void (await q(`UPDATE files SET status='waiting',why=$2,${lost} WHERE id=$1`, [id, refused]));
    return (await q<FileRow>(`UPDATE files SET status='reading',tries=tries+1,claimed_by=$2,read_at=now(),dollars=dollars+reserved,reserved=$3,why='' WHERE id=$1 RETURNING ${COLUMNS}`, [id, run, READING_DOLLARS]))[0];
  }, { begun: true });
}

const CLAIMED = "WHERE id=$1 AND status='reading' AND claimed_by=$2";
/** What one try cost, and the model and versions that made it. */
export interface Use {
  dollars: number;
  requests: number;
  input: number;
  output: number;
  by: string;
}
const USED = "dollars=dollars+$3,reserved=0,requests=requests+$4,input_tokens=input_tokens+$5,output_tokens=output_tokens+$6,read_by=$7";
const used = (u: Use) => [u.dollars, u.requests, u.input, u.output, u.by];
/** The reading is saved before anybody uses it. From here on, no try pays for it again. */
export const saveReading = (actor: Actor, id: string, run: string, reading: Reading, use: Use) =>
  forActor(actor, (q) => q(`UPDATE files SET status='read',reading=$8,${USED} ${CLAIMED}`, [id, run, ...used(use), JSON.stringify(reading)]));
/** `again`: the next run may try it once more. Otherwise a person has to look at the file. */
export const saveFailure = (actor: Actor, id: string, run: string, { why, again }: { why: string; again: boolean }, use: Use) =>
  forActor(actor, (q) => q(`UPDATE files SET status=CASE WHEN $9 AND tries<$10 THEN 'waiting' ELSE 'refused' END,why=$8,${USED} ${CLAIMED}`, [id, run, ...used(use), why.slice(0, 300), again, MOST_TRIES]));

/** What the action layer said about a reading. */
export const saveOutcome = (actor: Actor, id: string, { status, open = [], why = "", document = null }: { status: "unsure" | "recorded" | "second_copy" | "refused"; open?: OpenField[]; why?: string; document?: string | null }) =>
  forActor(actor, (q) => q("UPDATE files SET status=$2,open=$3,why=$4,document=$5 WHERE id=$1 AND status='read'", [id, status, JSON.stringify(open), why, document]));
/** A person's answers, for a file that waits for them. False when it does not wait any more. */
export const saveAnswers = async (actor: Actor, id: string, answers: Answers): Promise<boolean> =>
  (await forActor(actor, (q) => q("UPDATE files SET status='read',answers=answers||$2::jsonb WHERE id=$1 AND status='unsure' RETURNING id", [id, JSON.stringify(answers)]))).length > 0;
/** Somebody who answered has left the company, so no answer counts any more. */
export const forgetAnswers = (actor: Actor, id: string) => forActor(actor, (q) => q("UPDATE files SET answers='{}' WHERE id=$1 AND status='read'", [id]));
/** A person deals with this file in another way. It never becomes a record. */
export const putAside = async (who: Who, id: string): Promise<boolean> =>
  (await forActor(who, (q) => q("UPDATE files SET status='aside',why=$2 WHERE id=$1 AND status IN ('unsure','refused') RETURNING id", [id, `Put aside by ${who.name}.`]))).length > 0;
/** The files whose content became this record, the newest first. The caller's own scope decides whose they can be. */
export const recordedIn = (q: Query, orgId: string, document: string) => q<FileRow>(`SELECT ${COLUMNS} FROM files WHERE org_id=$1 AND document=$2 AND status='recorded' ORDER BY created_at DESC`, [orgId, document]);

/**
 * For the service levels: when each file arrived, and the record that it became. One that waits for a person, was refused
 * or was here already is left out: from then on nobody waits for the worker. The same for one that a person had to confirm.
 */
export const fileArrivals = (q: Query, orgId: string, since: Date) =>
  q<{ id: string; document: string | null; from: Date }>("SELECT 'file:'||id AS id,document,created_at AS from FROM files WHERE org_id=$1 AND created_at>=$2 AND answers='{}' AND (status IN ('waiting','reading','read') OR status='recorded' AND document IS NOT NULL)", [orgId, since]);
