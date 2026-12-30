import { z } from "zod";
import type { Query } from "./types.ts";

// One run at a time works on a case. The portal's CaseLease decides which one, and says so here with a number that only
// grows. An action is checked against it in its own transaction, so a run whose lease was taken over can't act any more.

export const Turn = z.strictObject({ document: z.string().min(1).max(40), fence: z.int().positive(), until: z.iso.datetime() });
export type Turn = z.infer<typeof Turn>;

/** A payment run and its agent session are one worker: the session has the run's own id. */
const workerOf = (run: string) => run.replace(/^sess_/, "");

/** Writes turns down, or makes them longer. Answers with the documents whose turn this really is: a newer one wins. */
export async function openTurns(q: Query, run: string, turns: readonly Turn[]): Promise<string[]> {
  const open: string[] = [];
  for (const { document, fence, until } of turns) {
    const rows = await q(
      `INSERT INTO case_turns(document,fence,run,until) SELECT $1,$2::bigint,$3,$4::timestamptz
       WHERE NOT EXISTS(SELECT FROM case_turns WHERE document=$1 AND fence>$2::bigint)
       ON CONFLICT(org_id,document,fence) DO UPDATE SET until=EXCLUDED.until,closed=false WHERE case_turns.run=EXCLUDED.run RETURNING document`,
      [document, fence, workerOf(run), until],
    );
    if (rows.length > 0) open.push(document);
  }
  return open;
}

/** Ends every turn of a run. */
export const closeTurns = async (q: Query, run: string): Promise<void> => void (await q("UPDATE case_turns SET closed=true WHERE run=$1 AND NOT closed", [workerOf(run)]));

/** Why this run may not act on these documents now. Work that a person started by hand has no turn, and acts while nobody else has one. */
export async function notItsTurn(q: Query, run: string, documents: readonly string[]): Promise<string | undefined> {
  const newest = await q<{ document: string; run: string; open: boolean; had: boolean }>(
    `SELECT DISTINCT ON (document) document,run,NOT closed AND until>now() AS open,
      EXISTS(SELECT FROM case_turns mine WHERE mine.document=t.document AND mine.run=$2) AS had
     FROM case_turns t WHERE document=ANY($1) ORDER BY document,fence DESC`,
    [documents, workerOf(run)],
  );
  const lost = newest.find((t) => t.run !== workerOf(run) && (t.open || t.had));
  return lost && `another run ${lost.open ? "is at work" : "has worked"} on ${lost.document}${lost.had ? ", and took it over from this one" : ""}`;
}
