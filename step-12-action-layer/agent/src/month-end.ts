import { z } from "zod";
import { TriageResult, type DocumentResult } from "../../shared/src/triage-result.ts";
import { ACTION_TOOLS, PAY, type Actions, type Said } from "./actions.ts";
import { documentProblems } from "./acceptance.ts";
import { inBatches } from "./batches.ts";
import type { Recorder } from "./events.ts";
import type { JobNotes } from "./job-book.ts";
import { READ_PROGRESS, SUBMIT_PART, WRITE_PROGRESS } from "./job-names.ts";
import type { DecidePermission } from "./permissions.ts";
import { readOnce, type Records } from "./records.ts";
import { SUBMIT } from "./submit.ts";
import { defineTool, type WorkerTool } from "./tools.ts";

// One session's work on a month-end job. The model decides in parts. Code checks each part, keeps the verdicts and knows
// what is left, so nothing depends on what the model remembers.

/** Documents in one part: one page of the list, so that a part fits in one answer. */
const PART = 20;
const PROGRESS_LENGTH = 8_000;
/** After this many refusals a document waits for the next session, or for a person. */
const REFUSALS = 3;

export interface MonthEndOptions {
  session: string;
  notes: JobNotes;
  records: Records;
  actions: Actions;
  rules: DecidePermission;
  recorder: Recorder;
  /** Only the evals switch it off, to measure what it is worth. */
  progressFile?: boolean;
}

export async function openMonthEnd(options: MonthEndOptions) {
  const { session, notes, records, actions, rules, recorder, progressFile = true } = options;
  const before = await notes.read();
  let open = new Set((await records.openInvoices()).map((i) => i.id));
  const verdicts = new Map(before.decided.map((d) => [d.document, d]));
  const refusals = new Map<string, number>();
  let hasRead = !progressFile;

  const left = () => [...open].filter((id) => !verdicts.has(id));
  const reachable = () => left().filter((id) => (refusals.get(id) ?? 0) < REFUSALS);
  const place = () => ({ decided: [...open].filter((id) => verdicts.has(id)).length, left: left().length, next: reachable().slice(0, PART) });

  const readProgress = defineTool(READ_PROGRESS, "Read this job's progress file, and what the host knows: how many documents have a verdict, how many are left, and which come next. Call this first, before any other tool.", z.strictObject({}), async () => {
    const { progress } = await notes.read();
    hasRead = true;
    return { progress_file: progress || "Empty: this is the first session of this job.", ...place() };
  });
  const writeProgress = defineTool(
    WRITE_PROGRESS,
    "Replace this job's progress file with a new text. A session that starts after a break reads it first, and knows nothing else about your work.",
    z.strictObject({ text: z.string().min(1).max(PROGRESS_LENGTH).describe("The whole file, in Markdown. It replaces the old one.") }),
    async ({ text }) => {
      await notes.writeProgress(session, text);
      return { saved: true };
    },
  );
  const submitPart = defineTool(
    SUBMIT_PART,
    `Hand over the verdicts of one part, at most ${PART} documents. Code checks each line you cite against the records. An accepted verdict is kept and final. A refused one comes back with its problems: correct it in the next part. The answer also names the documents that come next.`,
    TriageResult,
    async ({ documents }) => {
      if (documents.length === 0) throw new Error("This part is empty. Give one entry for each document you compared.");
      const seen = new Set<string>();
      const checked = await inBatches(
        documents.map((d) => ({ d, twice: seen.has(d.document) || !seen.add(d.document) })),
        async ({ d, twice }) => {
          const problems = twice ? ["has more than one verdict in this part"] : !open.has(d.document) ? ["is not an open document"] : verdicts.has(d.document) ? ["has a verdict already, which stays"] : await documentProblems(d, open, records);
          return { d, problems };
        },
      );
      const good = checked.filter((c) => c.problems.length === 0).map((c) => c.d);
      const kept = new Set(await notes.decide(session, good));
      for (const d of good) {
        if (kept.has(d.document)) verdicts.set(d.document, d);
      }
      const refused = checked.filter((c) => c.problems.length > 0).map(({ d, problems }) => ({ document: d.document, problems }));
      for (const { document } of refused) refusals.set(document, (refusals.get(document) ?? 0) + 1);
      return { accepted: kept.size, refused, ...place() };
    },
    { strict: true },
  );

  /** Reads the records again. A verdict that no longer holds is taken back, so the next session decides that document anew. */
  async function recheck(records: Records): Promise<void> {
    open = new Set((await records.openInvoices()).map((i) => i.id));
    const decided = [...verdicts.values()].filter((d) => open.has(d.document));
    const changed = (await inBatches(decided, async (d) => ((await documentProblems(d, open, records)).length > 0 ? [d.document] : []))).flat();
    if (changed.length > 0) await notes.reopen(session, changed);
    for (const id of changed) verdicts.delete(id);
  }

  function results(): DocumentResult[] {
    return [...open].flatMap((id) => verdicts.get(id) ?? []);
  }

  /** The gate in front of the tools: a fresh session looks at what is there before it does anything. */
  const decide: DecidePermission = async (tool, input, callId) => {
    if (!hasRead && tool !== READ_PROGRESS) return { behavior: "deny", reason: `Call ${READ_PROGRESS} first, alone: another session may have done a part of this job.` };
    // The matches are asked for at the end, by code, and nothing is handed over in one piece.
    if (tool === SUBMIT || (ACTION_TOOLS as readonly string[]).includes(tool)) return { behavior: "deny", reason: `A month-end job does not use ${tool}.` };
    return rules(tool, input, callId);
  };
  const tools: WorkerTool[] = [...(progressFile ? [readProgress, writeProgress] : []), { ...submitPart, ends: () => reachable().length === 0 }];

  /**
   * After the loop: what still has no verdict, and when nothing is left, one request for each match. The session does not
   * wait for a manager. A job that is started again asks for the same actions, and the action layer knows them.
   */
  async function finish(): Promise<{ left: string[]; documents: DocumentResult[]; asked: Said[] }> {
    await recheck(readOnce(records));
    const matches = left().length > 0 ? [] : results().filter((d) => d.decision === "match");
    const asked = await actions.ask(matches.map((d) => ({ kind: PAY, invoice_id: d.document, reason: d.message.slice(0, 600) })));
    if (asked.length > 0) recorder.asked(asked);
    return { left: left(), documents: results(), asked };
  }
  return { tools, decide, left, finish };
}
export type MonthEnd = Awaited<ReturnType<typeof openMonthEnd>>;
