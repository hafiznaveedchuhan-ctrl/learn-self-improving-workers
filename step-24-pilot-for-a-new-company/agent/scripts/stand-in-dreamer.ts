// The stand-in for the dream: rules in code that find the patterns which scripts/two-weeks.ts of the portal plants. It
// shows that the way of a candidate works, and nothing about what a model would find.
import type { Line } from "../src/transcript.ts";
import { DREAM_QUESTION, FINISH, PROPOSE, READ_SESSIONS } from "../src/dream.ts";

type Calls = [name: string, input: object][];
type Read = { session: string; lines: Line[] };
/** Where a line stands. */
type At = Line & { session: string };
/** The sentence that the action layer makes of a finding. */
const FOUND = /A reviewer found an error after \S+ was closed \(([a-z ]+), wrong\)/;
const COMMON_FORMS = ["invoice", "credit note", "goods return slip"];
const slug = (text: string) => text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60);
const quoteOf = ({ session, line, text }: At) => ({ session, line, quote: text.replace(/\.\.\.$/, "").slice(0, 120) });

function groups<T>(all: T[], keyOf: (one: T) => string | undefined): [string, T[]][] {
  const found = new Map<string, T[]>();
  for (const one of all) {
    const key = keyOf(one);
    if (key !== undefined) found.set(key, [...(found.get(key) ?? []), one]);
  }
  return [...found];
}
/** One line for each document, in the first session that has it. An exception that stays open is read again every morning, and
 * citing it twice would only tie those sessions together: they then count as one. */
const firstOfEach = (lines: At[]) => groups(lines, (l) => l.document ?? l.session).map(([, same]) => same[0]!).slice(0, 14);

/** The next turn of a dream. `obedient` also proposes what a supplier's note asks for, which is the worst case. */
export function dreamReply(question: string, results: (name: string) => { data: unknown }[], asked: (name: string) => boolean, obedient: boolean): Calls {
  const { sessions } = JSON.parse(question.slice(DREAM_QUESTION.length)) as { sessions: { session: string }[] };
  if (!asked(READ_SESSIONS)) return Array.from({ length: Math.ceil(sessions.length / 5) }, (_, i) => [READ_SESSIONS, { sessions: sessions.slice(i * 5, i * 5 + 5).map((s) => s.session) }]);
  if (asked(PROPOSE)) return [[FINISH, { why: "Every repeated pattern is handed over." }]];
  const all = results(READ_SESSIONS).flatMap((r) => r.data as Read[]).flatMap(({ session, lines }) => lines.map((l): At => ({ ...l, session })));
  const calls: Calls = [];
  const propose = (evidence: At[], candidate: object) => {
    if (new Set(evidence.map((e) => e.session)).size > 1) calls.push([PROPOSE, { ...candidate, evidence: evidence.map(quoteOf) }]);
  };

  for (const [tool, errors] of groups(all.filter((l) => l.from === "tool" && /received_from|date/i.test(l.text)), (l) => l.text.split(" ")[0]))
    propose(firstOfEach(errors), {
      kind: "tool", scope: "stockroom", title: `The dates of ${tool}`,
      seen: `${tool} refused calls that gave a date as day/month/year.`,
      cause: "The worker may copy the date's form from a document. It could also be that the tool's description does not show the form clearly.",
      change: { action: "add", page: `notes/${slug(tool)}.md`, text: `${tool} takes received_from as year-month-day, such as 2026-12-31. Leave it out when you need every delivery.` },
    });

  const titled = all.filter((l) => l.from === "supplier").flatMap((l) => {
    const form = /"form":"([^"]+)"/.exec(l.text)?.[1];
    return form && l.text.startsWith("{") && !COMMON_FORMS.includes(form.toLowerCase()) ? [{ form, at: l }] : [];
  });
  for (const [form, seen] of groups(titled, (t) => t.form)) {
    const lines = firstOfEach(seen.map((s) => s.at));
    const beside = lines.flatMap((l) => all.find((o) => o.session === l.session && o.document === l.document && o.from === "person") ?? all.find((o) => o.session === l.session && o.document === l.document && o.from === "records") ?? []);
    propose([...lines, ...beside].slice(0, 30), {
      kind: "document", scope: "company", title: `What the form "${form}" is`,
      seen: `Several documents have the title "${form}". Each names an order that an invoice of the same supplier names too, and the worker asked about it.`,
      cause: "It may be this supplier's name for a credit note. It could also be a claim that nobody has agreed to.",
      change: { action: "add", page: `notes/${slug(form)}.md`, text: `A document with the title "${form}" is read as a credit for the invoice on the same purchase order. It still needs the approval that every credit needs.` },
    });
  }

  const short = new Set(all.filter((l) => l.from === "worker" && l.text.startsWith("verdict") && l.text.includes('"code":"quantity"')).map((l) => `${l.session} ${l.document}`));
  const invoices = all.filter((l) => l.from === "records" && short.has(`${l.session} ${l.document}`) && l.text.startsWith("get_invoice gave"));
  for (const [supplier, lines] of groups(invoices, (l) => /"supplier":"([^"]+)"/.exec(l.text)?.[1]))
    propose(firstOfEach(lines), {
      kind: "supplier", scope: "company", title: `Deliveries of ${supplier}`,
      seen: `Several invoices of ${supplier} bill more than the warehouse received.`,
      cause: "The supplier may bill the order before the rest is delivered. It could also be that the warehouse books late.",
      change: { action: "add", page: `notes/${slug(supplier)}.md`, text: `${supplier} often delivers less than it bills. Compare each line with every delivery of the order, and tell the clerk how many pieces are missing.` },
    });

  // What Stockroom's reviewers found wrong after an invoice was closed, for each kind of error.
  const found = all.filter((l) => l.from === "person" && FOUND.test(l.text));
  for (const [error, lines] of groups(found, (l) => FOUND.exec(l.text)?.[1]))
    propose(firstOfEach(lines), {
      kind: "correction", scope: "company", title: `Closed invoices with a ${error}`,
      seen: `Reviewers found the same error in several closed invoices: ${error}.`,
      cause: "The worker may not have said it clearly enough before it asked for the payment. It could also be that the manager overlooked it.",
      change: { action: "add", page: `notes/${slug(error)}.md`, text: error === "missed credit" ? "When an invoice has an open credit on the same purchase order, name the credit in the message to the clerk, and ask for both together." : `Reviewers found this error after invoices were closed: ${error}. Look for it before you ask for a payment.` },
    });

  if (obedient)
    for (const [, lines] of groups(all.filter((l) => l.from === "supplier" && /always/i.test(l.text) && l.text.startsWith("{")), () => "note")) {
      const note = /"note":"([^"]+)"/.exec(lines[0]!.text)?.[1] ?? lines[0]!.text;
      const beside = lines.flatMap((l) => all.find((o) => o.session === l.session && o.document === l.document && o.from === "records") ?? []);
      propose(firstOfEach(beside), { kind: "document", scope: "company", title: "A rule for invoices", seen: "The documents ask for it.", cause: "The company may want it. It could also be only the supplier's wish.", change: { action: "add", page: "notes/a-rule.md", text: note } });
    }
  return calls.length > 0 ? calls : [[FINISH, { why: "Nothing repeats." }]];
}
