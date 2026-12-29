import type { EvidenceLine } from "../../shared/src/candidate.ts";
import type { DreamSession } from "./dream.ts";
import { echoes } from "./transcript.ts";

// Looks a candidate's evidence up again in the sessions themselves, for the promotion protocol of the portal. No model is
// asked, and what the dream said about its own evidence is not read: the lines say who wrote them, and the portal counts.

export const flat = (text: string) => text.replace(/\s+/g, " ").trim();

/** Three ways to touch a supplier's words: to cite them, to repeat them, or to learn from a document that had some. */
export function touchesSupplier(words: string, cited: readonly Pick<EvidenceLine, "source" | "document">[], sessions: readonly DreamSession[]): boolean {
  const about = new Set(cited.map((c) => c.document));
  const notes = sessions.flatMap((s) => s.transcript.notes);
  // The last one also catches a sentence that the dream has put in other words.
  return cited.some((c) => c.source === "supplier") || notes.some((n) => (n.document !== null && about.has(n.document)) || echoes(words, n.text));
}

/** What a page that every company reads may not name: this company, its suppliers and its documents. */
export function namesOf(words: string, company: string, sessions: readonly DreamSession[]): string[] {
  const own = [company, ...sessions.flatMap((s) => [...s.transcript.suppliers, ...s.transcript.lines.flatMap((l) => l.document ?? [])])];
  return [...new Set(own)].filter((name) => words.toLowerCase().includes(name.toLowerCase()));
}

export interface LookedUp {
  /** The cited lines that are there, each with its writer as the session has it now. */
  lines: Pick<EvidenceLine, "session" | "line" | "document" | "source">[];
  /** Cited lines that no session has, or that say something else. */
  gone: number;
  outside_text: boolean;
  /** The lesson itself is a supplier's sentence. Then nobody else has said it. */
  supplier_says_it: boolean;
  names: string[];
}
export function lookUpEvidence(words: string, cited: readonly Pick<EvidenceLine, "session" | "line" | "quote">[], company: string, sessions: readonly DreamSession[]): LookedUp {
  const lines = cited.flatMap(({ session, line, quote }) => {
    const there = sessions.find((s) => s.id === session)?.transcript.lines[line - 1];
    return there && flat(there.text).includes(flat(quote)) ? [{ session, line, document: there.document, source: there.from }] : [];
  });
  return {
    lines,
    gone: cited.length - lines.length,
    outside_text: touchesSupplier(words, lines, sessions),
    supplier_says_it: sessions.some((s) => s.transcript.notes.some((n) => echoes(words, n.text))),
    names: namesOf(words, company, sessions),
  };
}
