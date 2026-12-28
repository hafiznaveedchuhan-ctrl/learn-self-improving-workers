import { DurableObject, exports } from "cloudflare:workers";
import { z } from "zod";
import { acceptanceProblems, feedbackText } from "./acceptance.ts";
import { anthropicModel } from "./anthropic-model.ts";
import { answersFrom } from "./answers.ts";
import type { Connector } from "./connector.ts";
import { Recorder, type SessionEvent, type StoredEvent } from "./events.ts";
import { questionFor } from "./exceptions.ts";
import { groqModel } from "./groq-model.ts";
import { systemFor } from "./instructions.ts";
import { investigateTool } from "./investigate.ts";
import { MONTH_END_QUESTION } from "./job-names.ts";
import { openMonthEnd, type MonthEnd } from "./month-end.ts";
import { RunBudget, type Limits, type Stop } from "./limits.ts";
import { newRun, runLoop, type Answer, type RunResult, type RunState } from "./loop.ts";
import { sandboxFetch } from "./network.ts";
import { createPermissions, type DecidePermission } from "./permissions.ts";
import { costOf, type Usage } from "./prices.ts";
import { PROPOSE, proposeTool } from "./proposals.ts";
import type { ConfigSet, Resource } from "./resources.ts";
import { submitTool } from "./submit.ts";
import { defineTool, type WorkerTool } from "./tools.ts";
import { CredentialEnded } from "./vault.ts";
import { connectWithVault } from "./vault-connector.ts";

export interface SessionPlan {
  id: string;
  /** The one company, the one owner and the one vault of this session. "none" for a test of the network door. */
  org_id: string;
  owner: string;
  vault_id: string;
  company_name: string;
  budget: Limits;
  config: ConfigSet;
  versions: Record<keyof ConfigSet, Pick<Resource, "id" | "version">>;
  trigger: string;
  probeUrl?: string;
  /** The month-end job that this session works on. */
  job?: string;
  /** The exceptions of a payment run: this session decides these documents and no others, and proposes nothing. */
  documents?: string[];
}

interface Saved {
  plan: SessionPlan;
  part: number;
  status: "running" | "waiting" | "ended";
  state: RunState;
}

/** One session: its state, its events, and the loop that runs it. */
export class Session extends DurableObject<Env> {
  /** True while the loop runs in this instance. A restart in the middle loses it. */
  private active = false;

  start(plan: SessionPlan): Response {
    if (this.ctx.storage.kv.get("session")) return Response.json({ error: "This session exists already." }, { status: 409 });
    const question = plan.job ? MONTH_END_QUESTION : plan.documents ? questionFor(plan.documents) : plan.probeUrl ? `Fetch this page and say what it shows: ${plan.probeUrl}` : "Triage all open supplier documents.";
    return this.run({ plan, part: 1, status: "running", state: newRun(question) }, new Map());
  }

  /** Goes on after a pause, with the same vault. A session never stores a token. */
  answer(given: { approve: string[]; reject: string[]; because: string }): Response {
    const saved = this.ctx.storage.kv.get<Saved>("session");
    if (!saved) return Response.json({ error: "There is no such session." }, { status: 404 });
    if (saved.status !== "waiting") return Response.json({ error: `This session is ${this.statusOf(saved)}, not waiting.` }, { status: 409 });
    let answers: Map<string, Answer>;
    try {
      answers = answersFrom(saved.state.pending, given);
    } catch (error) {
      return Response.json({ error: (error as Error).message }, { status: 400 });
    }
    return this.run({ ...saved, part: saved.part + 1, status: "running" }, answers);
  }

  /**
   * The outer loop's word to the same session, after the check refused its triage. `after` is the
   * number of the event it answers, so the same refusal never gets two answers. The budget goes on.
   */
  feedback(after: number): Response {
    const saved = this.ctx.storage.kv.get<Saved>("session");
    if (!saved) return Response.json({ error: "There is no such session." }, { status: 404 });
    const seq = this.ctx.storage.kv.get<number>("seq") ?? 0;
    const last = this.ctx.storage.kv.get<StoredEvent>(eventKey(seq));
    if (saved.status !== "ended" || seq !== after || last?.type !== "session.ended" || last.accepted || last.stop.reason !== "finished")
      return Response.json({ error: "This session has no refused triage with this number." }, { status: 409 });
    const messages = [...saved.state.messages, { role: "user" as const, content: feedbackText(last.problems) }];
    return this.run({ ...saved, part: saved.part + 1, status: "running", state: { ...saved.state, messages, result: null } }, new Map(), last.problems);
  }

  read(): { status: string; events: StoredEvent[] } | undefined {
    const saved = this.ctx.storage.kv.get<Saved>("session");
    if (!saved) return undefined;
    return { status: this.statusOf(saved), events: [...this.ctx.storage.kv.list<StoredEvent>({ prefix: "event:" })].map(([, event]) => event) };
  }

  /** What a job asks before it goes to another session. */
  status(): string | undefined {
    const saved = this.ctx.storage.kv.get<Saved>("session");
    return saved && this.statusOf(saved);
  }

  private statusOf(saved: Saved): string {
    return saved.status === "running" && !this.active ? "interrupted" : saved.status;
  }

  /** Runs one part. The events go to storage first, and also to the caller as they happen. */
  private run(saved: Saved, answers: Map<string, Answer>, feedback?: string[]): Response {
    this.active = true;
    this.ctx.storage.kv.put("session", saved);
    const { readable, writable } = new IdentityTransformStream();
    const writer = writable.getWriter();
    const text = new TextEncoder();
    let seq = this.ctx.storage.kv.get<number>("seq") ?? 0;
    const emit = (event: SessionEvent) => {
      seq += 1;
      const stored: StoredEvent = { seq, time: new Date().toISOString(), ...event };
      this.ctx.storage.kv.put("seq", seq);
      this.ctx.storage.kv.put(eventKey(seq), stored);
      // A caller that has gone away does not stop the session. It can read the events later.
      writer.write(text.encode(`${JSON.stringify(stored)}\n`)).catch(() => {});
    };
    if (feedback) emit({ type: "session.feedback", problems: feedback });
    const work = this.execute(saved, answers, emit).finally(() => {
      this.active = false;
      writer.close().catch(() => {});
    });
    this.ctx.waitUntil(work);
    return new Response(readable, { headers: { "content-type": "application/x-ndjson", "x-session-id": saved.plan.id } });
  }

  private async execute({ plan, part, state }: Saved, answers: Map<string, Answer>, emit: (event: SessionEvent) => void): Promise<void> {
    const { agent, environment, policies } = plan.config;
    const { provider, id: model } = agent.model;
    const save = (status: Saved["status"], next: RunState) => this.ctx.storage.kv.put("session", { plan, part, status, state: next } satisfies Saved);
    const end = (stop: Stop, result: RunState, problems: string[], signInAgain = false) => {
      save("ended", result);
      const accepted = problems.length === 0 && stop.reason === "finished";
      emit({ type: "session.ended", stop, accepted, ...(signInAgain && { sign_in_again: true as const }), problems, result: result.result, answer: result.answer, ...result.spent });
    };
    emit({ type: "session.started", part, org_id: plan.org_id, owner: plan.owner, trigger: plan.trigger, provider: this.env.FAKE_MODEL_URL ? "stand-in, not a model" : provider, model, ...plan.versions, budget: plan.budget });

    const recorder = new Recorder(emit);
    const key = this.env.MODEL_API_KEY;
    const callModel = provider === "groq" ? groqModel(model, key, this.env.FAKE_MODEL_URL) : anthropicModel(model, key);
    const price = (usage: Usage) => costOf(model, usage);
    const budget = new RunBudget(plan.budget, Date.now, state.spent);
    let connector: Connector | undefined;
    let month: MonthEnd | undefined;
    try {
      const door = sandboxFetch(environment.network.allowed_hosts, emit);
      let tools: WorkerTool[];
      let decide: DecidePermission;
      if (plan.probeUrl) {
        // The test of the open door: one tool that fetches, and nothing of any company.
        tools = [fetchPage(door)];
        decide = async (tool) => (tool === FETCH_PAGE ? { behavior: "allow" } : { behavior: "deny", reason: `This session has no ${tool}.` });
      } else {
        connector = await connectWithVault(plan.vault_id, plan.org_id, agent.mcp_server.url, door);
        const desk = exports.Desk.getByName(plan.org_id);
        const proposals = { has: async (id: string) => desk.has(id), record: async (row: Parameters<Desk["record"]>[0]) => desk.record(row) };
        decide = createPermissions(policies, connector.records, proposals);
        if (plan.job) {
          // The company comes from the vault, never from the job's name.
          const notes = exports.Job.getByName(`${plan.org_id}/${plan.job}`);
          const other = await notes.claim(plan.id);
          if (other) throw new Error(`Session ${other} is still at work on ${plan.job}.`);
          month = await openMonthEnd({ session: plan.id, notes, records: connector.records, proposals, permissions: (records) => createPermissions(policies, records, proposals), recorder });
          decide = month.decide;
        }
        const offered: readonly string[] = agent.tools;
        if (plan.documents) {
          // A payment run lists and proposes by code. This session reads and decides, so it never waits for a person.
          const rules = decide;
          decide = async (tool, input, callId) => (tool === "list_open_invoices" || tool === PROPOSE ? { behavior: "deny", reason: `This session has no ${tool}. The payment run does that.` } : rules(tool, input, callId));
          const { turns, dollars, seconds } = policies.investigation_budget;
          const investigate = investigateTool({
            system: systemFor(agent, plan.company_name, "investigation"),
            documents: plan.documents,
            records: connector.records,
            tools: connector.tools,
            decide,
            callModel,
            costOf: price,
            limits: { turns, dollars, seconds },
            most: policies.investigations_per_session,
            parent: budget,
            recorder,
            before: state.turns,
          });
          tools = [...connector.tools.filter((t) => t.definition.name !== "list_open_invoices"), investigate, submitTool("the documents of this session")];
        } else tools = [...connector.tools, ...(month ? month.tools : [proposeTool(proposals, plan.id), submitTool()])];
        tools = tools.filter((t) => offered.includes(t.definition.name));
      }
      const loop = () => runLoop(
        state,
        {
          system: systemFor(agent, plan.company_name, plan.job ? { job: plan.job } : plan.documents && "exceptions"),
          tools,
          decide,
          callModel,
          costOf: price,
          budget,
          recorder,
          ...(month && { context: agent.month_end_context }),
        },
        answers,
      );
      if (month) {
        let stop: Stop = { reason: "finished", detail: "every open document has a verdict" };
        const answered = state.pending.length > 0 ? { pending: state.pending, answers } : undefined;
        if (!answered && month.left().length > 0) ({ stop, ...state } = await loop());
        const { left, documents, pending } = await month.finish(answered);
        state = { ...state, result: { documents }, pending: [] };
        if (left.length > 0) {
          const problem = `${left.length} open documents have no verdict yet, the first is ${left[0]}. Start ${plan.job} again to go on with them.`;
          return end(stop.reason === "finished" ? { reason: "incomplete", detail: problem } : stop, state, [problem]);
        }
        if (pending.length === 0) return end(stop, state, []);
        save("waiting", { ...state, result: null, pending });
        emit({ type: "session.waiting", pending: pending.map(({ subject, summary }) => ({ subject, summary })), ...state.spent });
        return;
      }
      const { stop, ...next }: RunResult = await loop();
      if (stop.reason === "waiting_for_approval") {
        save("waiting", next);
        emit({ type: "session.waiting", pending: next.pending.map(({ subject, summary }) => ({ subject, summary })), ...next.spent });
        return;
      }
      const problems = connector ? await acceptanceProblems(next.result, connector.records, plan.documents) : [];
      if (stop.reason !== "finished") problems.unshift(`the session stopped early: ${stop.reason} (${stop.detail})`);
      end(stop, next, problems);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      end({ reason: "failed", detail }, state, [detail], error instanceof CredentialEnded);
    } finally {
      await connector?.close().catch(() => {});
    }
  }
}

const eventKey = (seq: number) => `event:${String(seq).padStart(6, "0")}`;
const FETCH_PAGE = "fetch_page";
const fetchPage = (door: typeof fetch) =>
  defineTool(FETCH_PAGE, "Fetch one web page and return the start of its text.", z.strictObject({ url: z.url() }), async ({ url }) => {
    const response = await door(url, { signal: AbortSignal.timeout(10_000) });
    return { status: response.status, text: (await response.text()).slice(0, 500) };
  });
type Desk = import("./registry.ts").Desk;
