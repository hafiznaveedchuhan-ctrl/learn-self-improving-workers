import { z } from "zod";
import { Finding, type Evidence } from "../../shared/src/finding.ts";
import type { Recorder } from "./events.ts";
import { INVESTIGATE, INVESTIGATION, SUBMIT_FINDING } from "./exceptions.ts";
import { RunBudget, type Limits } from "./limits.ts";
import { newRun, runLoop, type RunOptions, type Turn } from "./loop.ts";
import type { DecidePermission } from "./permissions.ts";
import { readOnce, type Records } from "./records.ts";
import { AP_TOOLS, defineTool, type WorkerTool } from "./tools.ts";

// The subagent: the same loop with a narrow brief, its own messages, three read-only tools and its own small budget.
// One invoice goes in, one finding with checked evidence comes out. What it read never enters the worker's context.

const INVESTIGATOR_TOOLS: readonly string[] = AP_TOOLS.filter((name) => name !== "list_open_invoices");

export interface Investigations extends Pick<RunOptions, "callModel" | "costOf" | "sleep"> {
  system: string;
  /** The documents of the worker's own session. It can send no other one. */
  documents: readonly string[];
  records: Records;
  /** The connector's tools, of which the subagent gets three. */
  tools: WorkerTool[];
  /** policies.yaml, as for the worker: a tool that it denies is denied here too. */
  decide: DecidePermission;
  limits: Limits;
  most: number;
  /** The worker's own budget. Every dollar of the subagent is taken from it. */
  parent: RunBudget;
  recorder: Recorder;
  /** The worker's turns so far, so that a new part of the session does not start counting again. */
  before?: Turn[];
}

const Input = z.strictObject({ invoice_id: z.string().min(1).max(40).describe("One document of this session that you can't decide from what you have read.") });
const words = (error: unknown) => (error instanceof Error ? error.message : String(error));

export function investigateTool(options: Investigations): WorkerTool {
  const { documents, limits, most, parent, recorder } = options;
  const done = new Set((options.before ?? []).flatMap((t) => t.tools).filter((t) => t.name === INVESTIGATE && !t.failed).map((t) => String((t.input as { invoice_id?: unknown }).invoice_id)));
  return defineTool(
    INVESTIGATE,
    `Give one hard document to an investigator, who reads its records with a fresh eye and returns a finding with evidence. It costs a part of your budget, at most ${most} times in a session. Use it only when you have read a document's own records and still can't tell which reason code is right. You decide, not the investigator.`,
    Input,
    async ({ invoice_id }, callId) => {
      if (!documents.includes(invoice_id)) throw new Error(`${invoice_id} is not a document of this session.`);
      if (done.has(invoice_id)) throw new Error(`${invoice_id} was investigated already. Decide from that finding.`);
      if (done.size >= most) throw new Error(`This session has used its ${most} investigations. Decide from what you have read.`);
      done.add(invoice_id);
      const share = { turns: limits.turns, dollars: Math.min(limits.dollars, parent.limits.dollars - parent.dollars), seconds: Math.min(limits.seconds, parent.secondsLeft) };
      if (share.dollars <= 0 || share.seconds <= 0) throw new Error("The session has no budget left for an investigation.");
      const budget = new RunBudget(share);
      try {
        return await investigate(invoice_id, budget, { ...options, recorder: recorder.inside(callId) });
      } finally {
        parent.spend(budget.dollars);
      }
    },
  );
}

async function investigate(invoiceId: string, budget: RunBudget, { system, records, tools, decide, callModel, costOf, recorder, sleep }: Investigations): Promise<Finding> {
  let finding: Finding | undefined;
  const facts = readOnce(records);
  const submit: WorkerTool = {
    ...defineTool(
      SUBMIT_FINDING,
      "Hand over your finding about this one document, alone, as your last call. Code checks each piece of evidence against the records.",
      Finding,
      async (given) => {
        const problems = await evidenceProblems(given, invoiceId, facts);
        if (problems.length > 0) throw new Error(`This finding was not accepted:\n${problems.map((p) => `- ${p}`).join("\n")}`);
        finding = given;
        return { accepted: true };
      },
      { strict: true },
    ),
    ends: () => finding !== undefined,
  };
  const result = await runLoop(newRun(`${INVESTIGATION} ${invoiceId}.`), {
    system,
    tools: [...tools.filter((t) => INVESTIGATOR_TOOLS.includes(t.definition.name)), submit],
    decide: async (tool, input, callId) => {
      if (tool === SUBMIT_FINDING) return { behavior: "allow" };
      if (!INVESTIGATOR_TOOLS.includes(tool)) return { behavior: "deny", reason: `An investigator may not use ${tool}.` };
      if (tool === "get_invoice" && (input as { invoice_id?: unknown } | null)?.invoice_id !== invoiceId) return { behavior: "deny", reason: `This investigation is about ${invoiceId} only.` };
      const said = await decide(tool, input, callId);
      // Nobody waits for a subagent's question, so "ask" is a no here.
      return said.behavior === "ask" ? { behavior: "deny", reason: `An investigator may not use ${tool}.` } : said;
    },
    callModel,
    costOf,
    budget,
    recorder,
    ...(sleep && { sleep }),
  });
  if (!finding) throw new Error(`The investigation of ${invoiceId} gave no finding (${result.stop.reason}: ${result.stop.detail}). Decide from what you have read, or call it unclear.`);
  return finding;
}

/** What is wrong with a finding. An empty list means that every fact in it is in this company's records. */
export async function evidenceProblems(finding: Finding, invoiceId: string, records: Records): Promise<string[]> {
  if (finding.document !== invoiceId) return [`it is about ${finding.document}, not about ${invoiceId}`];
  if (finding.evidence.length === 0) return ["it has no evidence"];
  return badEvidence(finding.evidence, invoiceId, records);
}
/** The pieces of evidence that this company's records do not show. A flag about a gap uses it too. */
export async function badEvidence(evidence: readonly Evidence[], invoiceId: string, records: Records): Promise<string[]> {
  const problems = await Promise.all(
    evidence.map(async (e) => {
      const name = `${e.record} ${e.id}, ${e.sku ? `${e.sku}, ` : ""}${e.field}`;
      try {
        const real = await valuesOf(e, invoiceId, records);
        if (real.some((value) => value === e.value.trim() || (e.value.trim() !== "" && Number(value) === Number(e.value)))) return [];
        return [`${name}: you wrote "${e.value}", but the records show ${real.length > 0 ? real.map((v) => `"${v}"`).join(" or ") : "no such field"}`];
      } catch (error) {
        return [`${name}: the records could not confirm it (${words(error)})`];
      }
    }),
  );
  return problems.flat();
}

/** Every value that the records have for this field. */
async function valuesOf({ record, id, field, sku }: Evidence, invoiceId: string, records: Records): Promise<string[]> {
  const pick = (row: object) => {
    const value = (row as Record<string, unknown>)[field];
    return typeof value === "string" || typeof value === "number" ? [String(value)] : value === null ? ["null"] : [];
  };
  const ofLines = (lines: { sku: string }[]) => lines.filter((l) => l.sku === sku).flatMap(pick);
  const isThere = async (read: Promise<unknown>) => [(await read.then(() => true, () => false)) ? "yes" : "no"];
  if (record === "invoice") {
    if (id !== invoiceId) return [];
    const invoice = await records.invoice(id);
    if (field === "exists") return ["yes"];
    if (field === "same_order") return invoice.same_order.map((o) => o.id);
    return sku === null ? pick(invoice) : ofLines(invoice.lines);
  }
  if (record === "order") {
    if (field === "exists") return isThere(records.order(id));
    const order = await records.order(id);
    return sku === null ? pick(order) : ofLines(order.lines);
  }
  if (field === "exists") return isThere(records.receipts(id));
  const { po_id } = await records.invoice(invoiceId);
  const receipts = po_id ? await records.receipts(po_id) : [];
  return receipts.filter((r) => r.id === id).flatMap((r) => ofLines(r.lines));
}
