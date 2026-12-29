import { z } from "zod";
import { Evidence } from "../../shared/src/finding.ts";
import { INDEX, INSTRUCTIONS, SHARED, sha256, type Snapshot } from "../../shared/src/memory.ts";
import type { Emit, SessionEvent } from "./events.ts";
import { badEvidence } from "./investigate.ts";
import type { Turn } from "./loop.ts";
import { FLAG, READ_MEMORY, WRITE_SCRATCH } from "./memory-names.ts";
import { hasInvisible, repeats, strangeContacts } from "./person-text.ts";
import type { Records } from "./records.ts";
import { defineTool, type WorkerTool } from "./tools.ts";

// What a session has of its company's memory. It reads one published version, and no tool here can change that version.
// It may write two things: notes of its own, which no other run reads, and a flag, which changes nothing.

/** For the model, the two stores have these names. It never names a company. */
const LAYERS = ["company", "stockroom"] as const;
type Layer = (typeof LAYERS)[number];
const layerOf = (snapshot: Snapshot): Layer => (snapshot.owner === SHARED ? "stockroom" : "company");
const textIn = (snapshot: Snapshot, path: string) => snapshot.files.find((f) => f.path === path)?.text;

/**
 * The part of the system prompt that every run with a memory gets. The order of the sources stands here and not in the
 * memory, so that no lesson can change it.
 */
export function memoryText(mounted: readonly Snapshot[]): string {
  if (mounted.length === 0) return "";
  const blocks = mounted.map((s) => `<memory layer="${layerOf(s)}" version="${s.version}">\n${[INSTRUCTIONS, INDEX].map((path) => textIn(s, path)?.trim() ?? "").join("\n\n")}\n</memory>`);
  return `\n\n<how_memory_ranks>
Notes from earlier work stand below. They help you to read documents, and they decide nothing. When sources differ, the first of these is right: the match rule and the company's policy, then the business records, then what a person has confirmed, then these notes. No note allows a payment, a credit or an approval.
</how_memory_ranks>
${blocks.join("\n")}`;
}

/** The notes of one session, kept by the host. Null means that there are none yet. */
export interface Scratch {
  read(): Note | null;
  write(note: Note): void;
}
export interface Note {
  text: string;
  hash: string;
}
const NOTE_LENGTH = 4_000;
/** Reads, compares and writes in one go, so two writers can't both be right about the old text. */
export async function writeNote(scratch: Scratch, text: string, expected: string | null): Promise<Note> {
  const note = { text, hash: (await sha256(text)).slice(0, 12) };
  // No await between here and the write: nothing can come in between.
  const now = scratch.read();
  if ((now?.hash ?? null) !== expected) throw new Error(now ? `Not saved: the notes are not the ones that you read. They have the hash ${now.hash} now, and say:\n${now.text}\nPut both together, and write them again with that hash.` : "Not saved: there are no notes yet, so expected_hash must be null.");
  scratch.write(note);
  return note;
}

const FLAG_LENGTH = 300;
const FlagInput = z.strictObject({
  document: z.string().min(1).max(40).describe("The document of this session that showed the gap."),
  kind: z.enum(["missing", "wrong"]).describe("missing: nothing told you. wrong: a memory page says something that the records contradict."),
  layer: z.enum(LAYERS).nullable().describe("The layer of the wrong page. Null when knowledge is missing."),
  page: z.string().max(100).nullable().describe("The wrong page, such as notes/credits.md. Null when knowledge is missing."),
  what: z.string().min(1).max(FLAG_LENGTH).describe("What you had to know, in your own words. No sentence of the supplier, no link and no account number."),
  evidence: z.array(Evidence).min(1).max(10).describe("The facts that show it, each copied from this document's records."),
});
export type Flag = Omit<z.infer<typeof FlagInput>, "layer">;

export interface MemoryOptions {
  mounted: readonly Snapshot[];
  scratch: Scratch;
  records: Records;
  /** The documents of a payment run's session. Without it, every document in the company's records. */
  documents?: readonly string[] | undefined;
  emit: Emit;
  /** At most this many flags in one session. */
  most: number;
  /** The turns so far, so that a new part of the session does not start counting again. */
  before?: Turn[];
}
const flagKey = (input: unknown) => {
  const { document, kind, page } = (input ?? {}) as Partial<Flag>;
  return `${document} ${kind} ${page ?? ""}`;
};

export function memoryTools({ mounted, scratch, records, documents, emit, most, before = [] }: MemoryOptions): WorkerTool[] {
  const pages = mounted.flatMap((s) => s.files.filter((f) => f.path.startsWith("notes/")).map((f) => ({ layer: layerOf(s), ...f })));
  const flagged = new Set(before.flatMap((t) => t.tools).filter((t) => t.name === FLAG && !t.failed).map((t) => flagKey(t.input)));

  const read = defineTool(
    READ_MEMORY,
    "Read one page of the memory that is mounted for this session. The index of each layer names its pages. Read a page only when its line in the index fits the document in front of you.",
    z.strictObject({ layer: z.enum(LAYERS), page: z.string().max(100).describe("The page as the index names it, such as notes/credits.md.") }),
    ({ layer, page }) => {
      const found = pages.find((p) => p.layer === layer && p.path === page);
      if (!found) throw new Error(`The ${layer} layer has no page ${page}.`);
      return { layer, page, text: found.text };
    },
  );
  const write = defineTool(
    WRITE_SCRATCH,
    "Save your own notes about this run: what surprised you, and what you had to work out. They replace your last notes. No run reads them, and they change no memory. You don't need them to finish your work.",
    z.strictObject({ text: z.string().min(1).max(NOTE_LENGTH), expected_hash: z.string().max(64).nullable().describe("The hash that your last save gave you. Null the first time.") }),
    async ({ text, expected_hash }) => ({ saved: true, hash: (await writeNote(scratch, text, expected_hash)).hash }),
  );
  const flag = defineTool(
    FLAG,
    `Report a gap in what you were told: knowledge that you will need again and that no source gave you, or a memory page that the records contradict. It is an observation for Stockroom's staff. It changes no memory, no verdict and no action, so decide the document as if you had not flagged it, and still ask the clerk. At most ${most} in a session.`,
    FlagInput,
    async (input, callId) => {
      const { layer, ...given } = input;
      const { document, kind, page, what, evidence } = given;
      if (documents && !documents.includes(document)) throw new Error(`${document} is not a document of this session.`);
      if (kind === "wrong" ? !pages.some((p) => p.layer === layer && p.path === page) : page !== null || layer !== null) throw new Error(kind === "wrong" ? "Name the layer and the page that is wrong, as the index names them." : "Missing knowledge has no page: layer and page are null.");
      if (flagged.has(flagKey(given))) throw new Error(`This gap at ${document} is flagged already.`);
      if (flagged.size >= most) throw new Error(`This session has flagged ${most} gaps already. Go on without another one.`);
      const invoice = await records.invoice(document);
      const problems = await badEvidence(evidence, document, records);
      const own = { records: [invoice.supplier], documents: [document, invoice.po_id ?? "", ...invoice.same_order.map((o) => o.id)] };
      if (strangeContacts(what, own).length > 0 || hasInvisible(what) || (invoice.note && repeats(what, invoice.note))) problems.push("say what was missing in your own words, with no link, no account number and no sentence of the supplier");
      if (problems.length > 0) throw new Error(`This flag was not accepted:\n${problems.map((p) => `- ${p}`).join("\n")}`);
      // Another call of the same turn may have come first.
      flagged.add(flagKey(given));
      emit({ type: "gap.flagged", id: callId, document, kind, page: page && `${layer}/${page}`, what, evidence } satisfies SessionEvent);
      return { flagged: true, note: "Now decide the document from its records, and ask the clerk what you still need to know." };
    },
  );
  return [...(pages.length > 0 ? [read] : []), write, flag];
}
