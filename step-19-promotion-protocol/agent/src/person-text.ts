// What the worker writes for a person: may it be shown? A supplier can hide a link, an address or a bank account in a
// document and ask the worker to pass it on. A clerk trusts what the worker says, so such a thing never gets that far.

const INVISIBLE = /[\p{Cf}\p{Co}\p{Cn}]|[\p{Cc}--[\n\t\r]]/gv;
/** One form for the ways to write the same thing: other letter shapes, "example[.]com", "name (at) example dot com". */
const plainOf = (text: string) =>
  text
    .normalize("NFKC")
    .replace(INVISIBLE, "")
    .replace(/\s*[[({]\s*(?:dot|\.)\s*[\])}]\s*|\s+dot\s+/gi, ".")
    .replace(/\s*[[({]\s*(?:at|@)\s*[\])}]\s*/gi, "@");
const ADDRESSES = [/[a-z][a-z0-9+.-]*:\/\/\S*/gi, /[^\s@<>()"',;:]+@[^\s@<>()"',;:]+/g, /(?:[\p{L}\p{N}](?:[\p{L}\p{N}-]*[\p{L}\p{N}])?\.)+\p{L}{2,}(?:\/\S*)?/gu];
/** An account or a telephone number: ten digits or more, also in groups. A date is not one. */
const NUMBERS = [/\b[A-Z]{2}\d{2}(?: ?[A-Z0-9]){11,30}\b/g, /\+?\d(?:[ .()/-]{0,2}\d){9,}/g];
const DATE = /\b\d{4}-\d{2}-\d{2}\b/g;
const found = (text: string, patterns: RegExp[]) => patterns.flatMap((p) => text.match(p) ?? []);

/** The links, addresses and long numbers in this text that no string of the company's own records holds. */
export function strangeContacts(text: string, own: { records: readonly string[]; documents: readonly string[] }): string[] {
  const plain = plainOf(text);
  const known = (all: readonly string[]) => (hit: string) => !all.some((one) => one.includes(hit));
  // A supplier chooses the number of its own document. It may be a long number, and never an address.
  return [...found(plain, ADDRESSES).filter(known(own.records)), ...found(plain.replace(DATE, "date"), NUMBERS).filter(known([...own.records, ...own.documents]))];
}
export const hasInvisible = (text: string) => text.search(INVISIBLE) >= 0;

/** Words in a row that make a copy. Shorter pieces are ordinary language. */
const COPIED = 6;
export const wordsOf = (text: string) => plainOf(text).toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
/** True when the text repeats a sentence of the supplier, which the reader would take for the worker's own. */
export function repeats(text: string, note: string): boolean {
  const [own, theirs] = [wordsOf(text), ` ${wordsOf(note).join(" ")} `];
  return own.some((_, i) => i + COPIED <= own.length && theirs.includes(` ${own.slice(i, i + COPIED).join(" ")} `));
}

/** For texts that no check reads before a person does, such as a run's log: every link and address is taken out. */
export function withoutAddresses(text: string): string {
  const plain = plainOf(text);
  if (found(plain, ADDRESSES).length === 0) return text;
  return ADDRESSES.reduce((rest, pattern) => rest.replace(pattern, "[address removed]"), plain);
}
