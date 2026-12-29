import type { Answers } from "../../shared/src/extracted.ts";
import { MOST_BYTES, typeOf } from "../../shared/src/file-type.ts";
import { recordFile } from "./actions.ts";
import type { Who } from "./auth.ts";
import { READING_DOLLARS } from "./config.ts";
import { SERVICE, type Actor } from "./db.ts";
import { addFile, claimFile, fileOf, forgetAnswers, saveAnswers, saveFailure, saveOutcome, saveReading, type FileRow } from "./files.ts";
import { HostError, readInvoice } from "./host.ts";
import { queueEvent, rememberEvent } from "./queue.ts";
import { hashOf, keepOriginal, originalOf } from "./storage.ts";

// An invoice file on its way in: taken, read once, and handed to the action layer, which alone writes a record.

export class FileRefused extends Error {}

/** A name to show, and nothing else: no path, no control character, no second line. It never becomes a part of a key. */
export const cleanName = (name: string) => name.split(/[/\\]/).at(-1)!.normalize("NFC").replace(/[\p{C}<>"]/gu, "").trim().slice(-100) || "file";

/** A payment run as the worker itself. The Workflow reads the files that wait before it does anything else. */
async function startRun({ orgId }: Actor, key: string, trigger: string): Promise<void> {
  const [worker, requestId] = [{ orgId, userId: SERVICE }, crypto.randomUUID()];
  if (await rememberEvent(worker, { key, trigger, requestId })) await queueEvent(worker, key, requestId);
}

/** Keeps the original and its row, and starts a run. A file that is here already starts nothing. */
export async function takeIn(actor: Actor, { name, bytes, source, sentBy }: { name: string; bytes: Uint8Array; source: FileRow["source"]; sentBy: string }): Promise<{ file: FileRow; added: boolean }> {
  if (bytes.length > MOST_BYTES) throw new FileRefused(`This file is larger than ${MOST_BYTES / 1_000_000} MB.`);
  const type = typeOf(bytes);
  if (!type) throw new FileRefused("This is no PDF, PNG or JPEG file.");
  const sha256 = await hashOf(bytes);
  await keepOriginal(actor, sha256, bytes);
  const taken = await addFile(actor, { sha256, name: cleanName(name), type, bytes: bytes.length, source, sent_by: sentBy });
  // A first try may have stopped between the row and the event, so an unread file is asked for again. The key lets it start one run only.
  if (taken.added || (taken.file.status === "waiting" && taken.file.tries === 0)) await startRun(actor, `file:${sha256}`, source === "email" ? "an invoice by email" : "an uploaded invoice");
  return taken;
}

/** What a try counts for when the reader said nothing about it. */
const unanswered = (dollars: number) => ({ dollars, requests: 0, input: 0, output: 0, by: "" });
/** One reading, paid for once. What the service could not do is written down and waits for the next run: it never stops this one. */
export async function readStored(actor: Actor, id: string, run: string, company: string): Promise<void> {
  const file = await claimFile(actor, id, run);
  if (!file) return;
  const bytes = await originalOf(actor, file.sha256);
  if (!bytes) return void (await saveFailure(actor, id, run, { why: "The original is missing.", again: false }, unanswered(0)));
  let read: Awaited<ReturnType<typeof readInvoice>>;
  try {
    read = await readInvoice(actor.orgId, company, bytes, READING_DOLLARS);
  } catch (error) {
    if (!(error instanceof HostError)) throw error;
    // Without an answer nobody knows what was spent, so all of it counts. A refusal was before any model call.
    return void (await saveFailure(actor, id, run, { why: "The reader did not answer.", again: true }, unanswered(error.status >= 500 ? READING_DOLLARS : 0)));
  }
  const use = { dollars: read.dollars, requests: read.turns, input: read.input_tokens, output: read.output_tokens, by: `${read.model}; agent ${read.versions.agent}, policies ${read.versions.policies}` };
  if ("failed" in read) await saveFailure(actor, id, run, { why: read.failed, again: read.again }, use);
  else await saveReading(actor, id, run, read.reading, use);
}

/** Asks the action layer to write the record. It judges every field itself, whatever was shown here before. */
export async function settleFile(actor: Actor, id: string, run: string): Promise<FileRow | undefined> {
  const file = await fileOf(actor, id);
  if (file?.status !== "read") return file;
  let said: Awaited<ReturnType<typeof recordFile>>;
  try {
    said = await recordFile(actor, run, file);
  } catch (error) {
    if (!(error instanceof HostError && error.status === 403) || Object.keys(file.answers).length === 0) throw error;
    await forgetAnswers(actor, id);
    said = await recordFile(actor, run, { ...file, answers: {} });
  }
  if (said.status === "unsure") await saveOutcome(actor, id, said);
  else if (said.status === "recorded") await saveOutcome(actor, id, said);
  else if (said.status === "second_copy") await saveOutcome(actor, id, { ...said, why: said.same ? "The records hold this document already, with the same amounts." : "The records hold a document with this number already, with OTHER amounts. Ask the supplier which one counts." });
  else await saveOutcome(actor, id, { status: "refused", why: said.why });
  return fileOf(actor, id);
}

/** The signed-in person's own answers, for exactly the fields that are open. "changed" when the page they saw is an old one. */
export async function answerFile(who: Who, id: string, values: Map<string, string>): Promise<"answered" | "gone" | "changed"> {
  const file = await fileOf(who, id);
  if (!file) return "gone";
  if (file.status !== "unsure" || file.open.length !== values.size || !file.open.every((o) => values.has(o.name))) return "changed";
  const answers: Answers = Object.fromEntries([...values].map(([name, value]) => [name, { value: value.trim().slice(0, 100), by: who.userId }]));
  if (!(await saveAnswers(who, id, answers))) return "changed";
  let status: FileRow["status"] = "read";
  try {
    status = (await settleFile(who, id, "portal"))!.status;
  } catch (error) {
    // The answers are saved. The run that starts below asks again.
    if (!(error instanceof HostError)) throw error;
  }
  if (status === "recorded" || status === "read") await startRun(who, `file-confirmed:${crypto.randomUUID()}`, "an invoice file that a person confirmed");
  return "answered";
}
