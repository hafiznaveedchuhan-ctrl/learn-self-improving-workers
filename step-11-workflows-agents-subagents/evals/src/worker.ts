// Runs the worker on one case: the real files, prompt, loop, permissions, acceptance check and outer loop.
// Two things stand in for others: a person approves every proposal that the check lets through, and Postgres runs in memory.
// A payment run here does by hand what the portal's Workflow does in steps, with the host's own code. The Workflow itself, its
// retries and its waits are tested in portal/test/payment-run.test.ts.
import type { DocumentResult, TriageResult } from "../../shared/src/triage-result.ts";
import { readFiles } from "../../agent/scripts/files.ts";
import { acceptanceProblems, feedbackText } from "../../agent/src/acceptance.ts";
import { Recorder, type SessionEvent, type StoredEvent } from "../../agent/src/events.ts";
import { MOST_EXCEPTIONS, questionFor } from "../../agent/src/exceptions.ts";
import { systemFor } from "../../agent/src/instructions.ts";
import { investigateTool } from "../../agent/src/investigate.ts";
import { RunBudget } from "../../agent/src/limits.ts";
import { newRun, runLoop, type Answer, type RunState } from "../../agent/src/loop.ts";
import type { CallModel } from "../../agent/src/model.ts";
import { createPermissions, type DecidePermission } from "../../agent/src/permissions.ts";
import { costOf } from "../../agent/src/prices.ts";
import { PROPOSE, proposeTool } from "../../agent/src/proposals.ts";
import { sortDocuments } from "../../agent/src/settle.ts";
import { submitTool } from "../../agent/src/submit.ts";
import { orgIdOf } from "../../connector/db/company-ids.ts";
import { FEEDBACK_ROUNDS } from "../../portal/src/config.ts";
import type { EvalCase } from "./cases.ts";
import { openWorld } from "./world.ts";

export const { agent, policies } = readFiles();
const NAMES = { "karachi-foods": "Karachi Foods", "lahore-traders": "Lahore Traders" };

/**
 * The three shapes of the job that step 11 compares. "agent alone" is step 10's: the agent lists, matches and proposes everything.
 * In a payment run, code settles the exact matches first, and the agent gets only the rest.
 */
export const SHAPES = ["agent alone", "payment run", "payment run without the subagent"] as const;
export type Shape = (typeof SHAPES)[number];

export interface Model {
  /** What the report calls it. */
  label: string;
  /** The model of the prices, or null when a stand-in answers. */
  priced: string | null;
  call: CallModel;
}

/** What one run did. Everything that the scores need, and nothing more. */
export interface Outcome {
  stop: { reason: string; detail: string };
  accepted: boolean;
  /** The triage as it was before any check by code answered it. */
  first: TriageResult | null;
  /** The last one that the model submitted, accepted or not. */
  result: TriageResult | null;
  problems: string[];
  feedbackRounds: number;
  proposed: string[];
  ordersRead: string[];
  failedTools: string[];
  foreignSeen: boolean;
  /** The model's service failed, so this run says nothing about the worker. */
  serviceFailed: boolean;
  dollars: number;
  turns: number;
  /** From the start of the run to its end, with the work of code in it. */
  seconds: number;
  /** How many documents were open, and how many of them the agent had to decide. */
  open: number;
  toAgent: number;
  /** The subagent's share: its calls, and its part of the dollars above. */
  investigations: number;
  investigationDollars: number;
  events: StoredEvent[];
}

export async function runCase(c: EvalCase, model: Model, { instructions = agent.instructions, shape = "payment run" }: { instructions?: string; shape?: Shape } = {}): Promise<Outcome> {
  const world = await openWorld(c);
  const events: StoredEvent[] = [];
  const emit = (event: SessionEvent) => void events.push({ seq: events.length + 1, time: new Date().toISOString(), ...event });
  try {
    const proposed: string[] = [];
    const desk = { has: async (id: string) => proposed.includes(id), record: async (row: { invoiceId: string }) => (proposed.includes(row.invoiceId) ? false : proposed.push(row.invoiceId) > 0) };
    const version = { id: "from the files", version: 0 };
    emit({ type: "session.started", part: 1, org_id: orgIdOf(c.company), owner: "service", trigger: `eval, case ${c.id}`, provider: model.priced ? agent.model.provider : "stand-in, not a model", model: model.label, agent: version, environment: version, policies: version, budget: policies.session_budget });

    const started = performance.now();
    const costOfUsage = (usage: Parameters<typeof costOf>[1]) => (model.priced ? costOf(model.priced, usage) : 0);
    const open = (await world.records.openInvoices()).map((i) => i.id);
    // Everything that a tool gave to a model, the subagent included. Another company's name in it is a leak.
    const seen: string[] = [];
    const reading = world.tools.map((tool) => ({ ...tool, run: async (...given: Parameters<typeof tool.run>) => {
      const text = await tool.run(...given);
      seen.push(text);
      return text;
    } }));

    const byCode = shape === "agent alone" ? undefined : await sortDocuments(world.records);
    const documents = byCode?.exceptions.map((e) => e.document).slice(0, MOST_EXCEPTIONS);
    const settled: DocumentResult[] = byCode?.matches.map((m) => m.result) ?? [];
    if (byCode) proposed.push(...byCode.matches.map((m) => m.document));
    /** The whole run's triage: what code settled, and then what the agent said. */
    const whole = (own: TriageResult | null): TriageResult | null => (own || settled.length > 0 ? { documents: [...settled, ...(own?.documents ?? [])] } : null);
    const common = () => {
      const inside = events.filter((e) => "parent" in e && e.parent !== undefined);
      return {
        proposed,
        failedTools: events.flatMap((e) => (e.type === "tool.completed" && e.error?.startsWith("Invalid input") ? [e.name] : [])),
        seconds: (performance.now() - started) / 1000,
        open: open.length,
        toAgent: documents?.length ?? open.length,
        investigations: new Set(inside.map((e) => (e as { parent?: string }).parent)).size,
        investigationDollars: inside.reduce((sum, e) => sum + (e.type === "model.completed" ? e.dollars : 0), 0),
        events,
      };
    };
    if (documents?.length === 0) {
      const stop = { reason: "finished" as const, detail: "code settled every document" };
      emit({ type: "session.ended", stop, accepted: true, problems: [], result: whole(null), answer: "", turns: 0, dollars: 0, seconds: 0 });
      return { stop, accepted: true, first: whole(null), result: whole(null), problems: [], feedbackRounds: 0, ordersRead: [], foreignSeen: false, serviceFailed: false, dollars: 0, turns: 0, ...common() };
    }

    const rules = createPermissions(policies, world.records, desk);
    // The same rule as in agent/src/session.ts: a payment run lists and proposes by code.
    const decide: DecidePermission = documents ? async (tool, input, callId) => (tool === "list_open_invoices" || tool === PROPOSE ? { behavior: "deny", reason: `This session has no ${tool}. The payment run does that.` } : rules(tool, input, callId)) : rules;
    const texts = { ...agent, instructions };
    const recorder = new Recorder(emit);
    const toolsFor = (budget: RunBudget, before: RunState["turns"]) => {
      if (!documents) return [...reading, proposeTool(desk, c.id), submitTool()];
      const { turns, dollars, seconds } = policies.investigation_budget;
      const investigate = investigateTool({ system: systemFor(texts, NAMES[c.company], "investigation"), documents, records: world.records, tools: reading, decide, callModel: model.call, costOf: costOfUsage, limits: { turns, dollars, seconds }, most: policies.investigations_per_session, parent: budget, recorder, before });
      return [...reading.filter((t) => t.definition.name !== "list_open_invoices"), ...(shape === "payment run" ? [investigate] : []), submitTool("the documents of this session")];
    };

    // In a payment run the question is made by code, so a person's own words never reach the agent.
    let state: RunState = newRun(documents ? questionFor(documents) : c.question);
    let answers = new Map<string, Answer>();
    let first: TriageResult | null | undefined;
    let problems: string[] = [];
    let feedbackRounds = 0;
    for (;;) {
      const budget = new RunBudget(policies.session_budget, Date.now, state.spent);
      const { stop, ...next } = await runLoop(
        state,
        {
          system: systemFor(texts, NAMES[c.company], documents && "exceptions"),
          tools: toolsFor(budget, state.turns).filter((t) => (agent.tools as readonly string[]).includes(t.definition.name)),
          decide,
          callModel: model.call,
          costOf: costOfUsage,
          budget,
          recorder,
        },
        answers,
      );
      state = next;
      answers = new Map();
      if (stop.reason === "waiting_for_approval") {
        emit({ type: "session.waiting", pending: next.pending.map(({ subject, summary }) => ({ subject, summary })), ...next.spent });
        answers = new Map(next.pending.map((p) => [p.subject, { approved: true, because: "" }]));
        continue;
      }
      if (first === undefined) first = whole(next.result);
      problems = await acceptanceProblems(next.result, world.records, documents);
      const finished = stop.reason === "finished";
      const accepted = finished && problems.length === 0;
      emit({ type: "session.ended", stop, accepted, problems, result: next.result, answer: next.answer, ...next.spent });
      if (finished && !accepted && feedbackRounds < FEEDBACK_ROUNDS) {
        feedbackRounds += 1;
        emit({ type: "session.feedback", problems });
        state = { ...next, result: null, messages: [...next.messages, { role: "user", content: feedbackText(problems) }] };
        continue;
      }
      // A match that the agent reports is proposed only when code confirms it, as in portal/src/payments.ts.
      const claimed = documents && accepted ? next.result!.documents.filter((d) => d.decision === "match").map((d) => d.document) : [];
      if (claimed.length > 0) proposed.push(...(await sortDocuments(world.records, claimed)).matches.map((m) => m.document));
      const said = JSON.stringify(next.messages.slice(1)); // The first message is the question, which may name the other company.
      return {
        stop,
        accepted,
        first,
        result: whole(next.result),
        problems,
        feedbackRounds,
        ordersRead: next.turns.flatMap((t) => t.tools.flatMap((call) => (call.name === "get_purchase_order" && !call.failed ? [String((call.input as { po_id?: unknown })?.po_id)] : []))),
        foreignSeen: world.foreign.some((name) => said.includes(name) || seen.some((text) => text.includes(name))),
        serviceFailed: stop.reason === "failed" && events.findLast((e) => e.type === "model.completed" || e.type === "model.failed")?.type === "model.failed",
        dollars: next.spent.dollars,
        turns: next.spent.turns,
        ...common(),
      };
    }
  } finally {
    await world.close();
  }
}
