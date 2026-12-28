import type { Answer, Pending } from "./loop.ts";

/** Reads a person's answers from the command line. Every waiting proposal needs exactly one. */
export function answersFrom(pending: Pending[], values: { approve?: string[]; reject?: string[]; because?: string }): Map<string, Answer> {
  const ids = (list: string[] = []) => list.flatMap((v) => v.split(",")).map((v) => v.trim()).filter(Boolean);
  const [approve, reject] = [ids(values.approve), ids(values.reject)];
  const waiting = pending.map((p) => p.invoiceId);
  const strange = [...approve, ...reject].filter((id) => !waiting.includes(id));
  if (strange.length > 0) throw new Error(`No proposal waits for ${strange.join(", ")}. Waiting: ${waiting.join(", ")}.`);
  const both = approve.filter((id) => reject.includes(id));
  if (both.length > 0) throw new Error(`${both.join(", ")} is both approved and rejected.`);
  const missing = waiting.filter((id) => !approve.includes(id) && !reject.includes(id));
  if (missing.length > 0) throw new Error(`Answer every proposal with --approve or --reject. Still open: ${missing.join(", ")}.`);
  return new Map(waiting.map((id) => [id, { approved: approve.includes(id), because: reject.includes(id) ? (values.because ?? "") : "" }]));
}
