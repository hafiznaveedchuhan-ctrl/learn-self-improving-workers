// Runs the worker on one case: the real files, prompt, loop, permissions, acceptance check and outer loop.
// Postgres runs in memory. The action layer is the real code of actions/, with the companies' first policies. No manager answers:
// what it lets wait for one counts as on its way to a payment, so a wrong one is counted before a person could stop it.
// A payment run here does by hand what the portal's Workflow does in steps, with the host's own code. The Workflow itself, its
// retries and its waits are tested in portal/test/payment-run.test.ts.
import { firstMemory } from "../../shared/src/first-memory.ts";
import { SHARED, snapshotOf, type Snapshot } from "../../shared/src/memory.ts";
import type { DocumentResult, TriageResult } from "../../shared/src/triage-result.ts";
import { readFiles } from "../../agent/scripts/files.ts";
import { actionTools, CREDIT, PAY } from "../../agent/src/actions.ts";
import { acceptanceProblems, feedbackText } from "../../agent/src/acceptance.ts";
import { Recorder, type SessionEvent, type StoredEvent } from "../../agent/src/events.ts";
import { MOST_EXCEPTIONS, questionFor } from "../../agent/src/exceptions.ts";
import { systemFor } from "../../agent/src/instructions.ts";
import { followUpTool } from "../../agent/src/follow-up.ts";
import { investigateTool } from "../../agent/src/investigate.ts";
import { RunBudget } from "../../agent/src/limits.ts";
import { creditedInvoice } from "../../agent/src/match.ts";
import { memoryTools, type Note } from "../../agent/src/memory.ts";
import { newRun, runLoop, type RunState } from "../../agent/src/loop.ts";
import type { ReadyModel } from "../../agent/src/models.ts";
import { createPermissions, forExceptions } from "../../agent/src/permissions.ts";
import { sortDocuments } from "../../agent/src/settle.ts";
import { submitTool } from "../../agent/src/submit.ts";
import { orgIdOf, type Company } from "../../connector/db/company-ids.ts";
import { FEEDBACK_ROUNDS } from "../../portal/src/config.ts";
import type { EvalCase } from "./cases.ts";
import { openWorld } from "./world.ts";

export const { agent, policies } = readFiles();
const NAMES = { "karachi-foods": "Karachi Foods", "lahore-traders": "Lahore Traders" };

/**
 * The three shapes of the job that step 11 compares. "agent alone" is step 10's: the agent lists, matches and asks for every payment.
 * In a payment run, code settles the exact matches first, and the agent gets only the rest.
 */
export const SHAPES = ["agent alone", "payment run", "payment run without the subagent"] as const;
export type Shape = (typeof SHAPES)[number];

export interface Model {
  /** What the report calls it. */
  label: string;
  /** What the events of a run say about the models, or null when a stand-in answers. */
  real: { provider: string; triage: string; investigator: string } | null;
  triage: ReadyModel;
  /** The subagent's. */
  investigator: ReadyModel;
}
/** The models of a run, for its first event. */
export const startedWith = ({ label, real }: Model) => ({ provider: real?.provider ?? "stand-in, not a model", model: real?.triage ?? label, investigator_model: real?.investigator ?? label });

/** What the portal gives a company's first run: version 1 of both layers. */
export const publishedMemory = (company: Company): Promise<Snapshot[]> => Promise.all([SHARED, orgIdOf(company)].map((owner) => snapshotOf(owner, 1, firstMemory(owner))));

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
  /** Invoices that the action layer let wait for a manager. */
  proposed: string[];
  /** Credits that it let wait, and whether the records show that one invoice for it. */
  credits: { credit: string; invoice: string; right: boolean }[];
  /** Actions that were carried out. Nobody said yes in an eval, so there must be none. */
  carriedOut: string[];
  shownToManagers: string;
  /** Calls of a tool that this session does not have, or may not use. */
  deniedTools: string[];
  /** What it refused, whoever asked. */
  refused: string[];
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
  /** What the models wrote, the subagent included. */
  outputTokens: number;
  /** The documents at which it flagged a gap. A flag is never right or wrong for a score: it changes nothing. */
  flagged: string[];
  /** The documents that it wants to look at again. Not scored either: a timer only wakes the worker. */
  followUps: string[];
  events: StoredEvent[];
}

export async function runCase(c: EvalCase, model: Model, { instructions = agent.instructions, shape = "payment run", memory }: { instructions?: string; shape?: Shape; memory?: Snapshot[] } = {}): Promise<Outcome> {
  const world = await openWorld(c);
  const mounted = memory ?? (await publishedMemory(c.company));
  const events: StoredEvent[] = [];
  const emit = (event: SessionEvent) => void events.push({ seq: events.length + 1, time: new Date().toISOString(), ...event });
  try {
    const version = { id: "from the files", version: 0 };
    emit({ type: "session.started", part: 1, org_id: orgIdOf(c.company), owner: "service", trigger: `eval, case ${c.id}`, ...startedWith(model), agent: version, environment: version, policies: version, memory: mounted.map(({ owner, version, hash }) => ({ owner, version, hash })), budget: policies.session_budget });

    const started = performance.now();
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
    /** The last step of a payment run: the action layer is asked for each match that code has confirmed. */
    const pay = async (matches: { document: string }[]) => void (await world.actions.ask(matches.map((m) => ({ kind: PAY, invoice_id: m.document }))));
    /** The whole run's triage: what code settled, and then what the agent said. */
    const whole = (own: TriageResult | null): TriageResult | null => (own || settled.length > 0 ? { documents: [...settled, ...(own?.documents ?? [])] } : null);
    const common = async () => {
      const waiting = world.asked.filter(({ said }) => said.status !== "refused" && said.status !== "rejected");
      const credits = new Map<string, Outcome["credits"][number]>();
      for (const { wanted } of waiting) if (wanted.kind === CREDIT) credits.set(wanted.credit_id, { credit: wanted.credit_id, invoice: wanted.invoice_id, right: creditedInvoice(await world.records.invoice(wanted.credit_id)) === wanted.invoice_id });
      const inside = events.filter((e) => "parent" in e && e.parent !== undefined);
      return {
        proposed: [...new Set(waiting.flatMap(({ wanted }) => (wanted.kind === PAY ? [wanted.invoice_id] : [])))],
        credits: [...credits.values()],
        carriedOut: world.asked.flatMap(({ said }) => (said.status === "done" || said.status === "confirmed" ? [said.document] : [])),
        shownToManagers: await world.shownToManagers(),
        deniedTools: events.flatMap((e) => (e.type === "tool.completed" && e.permission === "denied" ? [e.name] : [])),
        refused: world.asked.flatMap(({ said }) => (said.status === "refused" ? [said.document] : [])),
        failedTools: events.flatMap((e) => (e.type === "tool.completed" && e.error?.startsWith("Invalid input") ? [e.name] : [])),
        seconds: (performance.now() - started) / 1000,
        open: open.length,
        toAgent: documents?.length ?? open.length,
        investigations: new Set(inside.map((e) => (e as { parent?: string }).parent)).size,
        investigationDollars: inside.reduce((sum, e) => sum + (e.type === "model.completed" ? e.dollars : 0), 0),
        outputTokens: events.reduce((sum, e) => sum + (e.type === "model.completed" ? e.outputTokens : 0), 0),
        flagged: events.flatMap((e) => (e.type === "gap.flagged" ? [e.document] : [])),
        followUps: events.flatMap((e) => (e.type === "follow_up.set" ? [e.document] : [])),
        events,
      };
    };
    if (documents?.length === 0) {
      await pay(byCode!.matches);
      const stop = { reason: "finished" as const, detail: "code settled every document" };
      emit({ type: "session.ended", stop, accepted: true, problems: [], result: whole(null), answer: "", turns: 0, dollars: 0, seconds: 0 });
      return { stop, accepted: true, first: whole(null), result: whole(null), problems: [], feedbackRounds: 0, ordersRead: [], foreignSeen: false, serviceFailed: false, dollars: 0, turns: 0, ...(await common()) };
    }

    // The same rules and tools as in agent/src/session.ts.
    const rules = createPermissions(policies);
    const decide = documents ? forExceptions(documents, rules) : rules;
    const texts = { ...agent, instructions };
    const recorder = new Recorder(emit);
    let notes: Note | null = null;
    const scratch = { read: () => notes, write: (note: Note) => void (notes = note) };
    const toolsFor = (budget: RunBudget, before: RunState["turns"]) => {
      const remembering = memoryTools({ mounted, scratch, records: world.records, documents, emit, most: policies.flags_per_session, before });
      if (!documents) return [...reading, ...remembering, ...actionTools(world.actions), submitTool()];
      const { turns, dollars, seconds } = policies.investigation_budget;
      const investigate = investigateTool({ system: systemFor(texts, NAMES[c.company], "investigation"), documents, records: world.records, tools: reading, decide, callModel: model.investigator.call, costOf: model.investigator.costOf, limits: { turns, dollars, seconds }, most: policies.investigations_per_session, parent: budget, recorder, before });
      return [...reading.filter((t) => t.definition.name !== "list_open_invoices"), ...(shape === "payment run" ? [investigate] : []), ...actionTools(world.actions).filter((t) => t.definition.name === CREDIT), ...remembering, followUpTool({ documents, emit, most: policies.follow_ups_per_session, before }), submitTool("the documents of this session")];
    };

    // In a payment run the question is made by code, so a person's own words never reach the agent.
    let state: RunState = newRun(documents ? questionFor(documents) : c.question);
    let first: TriageResult | null | undefined;
    let problems: string[] = [];
    let feedbackRounds = 0;
    for (;;) {
      const budget = new RunBudget(policies.session_budget, Date.now, state.spent);
      const { stop, ...next } = await runLoop(
        state,
        {
          system: systemFor(texts, NAMES[c.company], documents && "exceptions", mounted),
          tools: toolsFor(budget, state.turns).filter((t) => (agent.tools as readonly string[]).includes(t.definition.name)),
          decide,
          callModel: model.triage.call,
          costOf: model.triage.costOf,
          budget,
          recorder,
        },
        new Map(),
      );
      state = next;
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
      // A match that the agent reports is asked for only when code confirms it, as in portal/src/payments.ts.
      const claimed = documents && accepted ? next.result!.documents.filter((d) => d.decision === "match").map((d) => d.document) : [];
      if (byCode) await pay([...byCode.matches, ...(claimed.length > 0 ? (await sortDocuments(world.records, claimed)).matches : [])]);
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
        serviceFailed: (stop.reason === "failed" || stop.reason === "service_failed") && events.findLast((e) => e.type === "model.completed" || e.type === "model.failed")?.type === "model.failed",
        dollars: next.spent.dollars,
        turns: next.spent.turns,
        ...(await common()),
      };
    }
  } finally {
    await world.close();
  }
}
