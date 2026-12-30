import { DurableObject, exports } from "cloudflare:workers";
import { z } from "zod";
import type { Snapshot } from "../../shared/src/memory.ts";
import { actionLayer, actionTools, CREDIT } from "./actions.ts";
import { acceptanceProblems, feedbackText } from "./acceptance.ts";
import { answersFrom } from "./answers.ts";
import type { Connector } from "./connector.ts";
import { Recorder, type SessionEvent, type StoredEvent } from "./events.ts";
import { questionFor, type StaffAnswer } from "./exceptions.ts";
import { followUpTool } from "./follow-up.ts";
import { systemFor } from "./instructions.ts";
import { investigateTool } from "./investigate.ts";
import { MONTH_END_QUESTION } from "./job-names.ts";
import { nameOf, readyModel, type ReadyModel } from "./models.ts";
import { openMonthEnd, type MonthEnd } from "./month-end.ts";
import { RunBudget, type Limits, type Stop } from "./limits.ts";
import { memoryTools, type Note, type Scratch } from "./memory.ts";
import { newRun, runLoop, type Answer, type RunResult, type RunState } from "./loop.ts";
import { sandboxFetch } from "./network.ts";
import { lineTo, modelFor } from "./on-purpose.ts";
import { withoutAddresses } from "./person-text.ts";
import { createPermissions, forExceptions, type DecidePermission } from "./permissions.ts";
import type { ConfigSet, Resource } from "./resources.ts";
import { submitTool } from "./submit.ts";
import { defineTool, type WorkerTool } from "./tools.ts";
import { ServiceFailed } from "./again.ts";
import { transcriptOf, type Transcript } from "./transcript.ts";
import { CredentialEnded } from "./vault.ts";
import { connectWithVault } from "./vault-connector.ts";

export const PURPOSES = ["work", "eval"] as const;
export type Purpose = (typeof PURPOSES)[number];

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
  /** What the session is for. A dream learns from work only: an eval or a trial teaches nothing about a customer. */
  purpose: Purpose;
  probeUrl?: string;
  /** The month-end job that this session works on. */
  job?: string;
  /** The exceptions of a payment run: this session decides these documents and no others, and asks for no payment. */
  documents?: string[];
  /** What the company's staff answered about these documents. A fact for the worker, and never a permission. */
  answers?: StaffAnswer[];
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

  /** `memory` is what this session reads of it, from its first turn to its last. A version that is published meanwhile changes nothing here. */
  start(plan: SessionPlan, memory: Snapshot[] = []): Response {
    if (this.ctx.storage.kv.get("session")) return Response.json({ error: "This session exists already." }, { status: 409 });
    this.ctx.storage.kv.put("memory", memory);
    const question = plan.job ? MONTH_END_QUESTION : plan.documents ? questionFor(plan.documents, plan.answers) : plan.probeUrl ? `Fetch this page and say what it shows: ${plan.probeUrl}` : "Triage all open supplier documents.";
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

  /** The events, and the session's own notes for the portal to keep. Nobody but the operator reads this. */
  read(): { status: string; events: StoredEvent[]; scratch: Note | null } | undefined {
    const saved = this.ctx.storage.kv.get<Saved>("session");
    if (!saved) return undefined;
    return { status: this.statusOf(saved), events: [...this.ctx.storage.kv.list<StoredEvent>({ prefix: "event:" })].map(([, event]) => event), scratch: this.scratch.read() };
  }

  /** For a dream: what was said and done, as numbered lines, and whose session it was. Only a session that has ended has one. */
  transcript(): { org_id: string; purpose: Purpose; transcript: Transcript } | undefined {
    const saved = this.ctx.storage.kv.get<Saved>("session");
    if (saved?.status !== "ended") return undefined;
    return { org_id: saved.plan.org_id, purpose: saved.plan.purpose, transcript: transcriptOf(saved.state.messages) };
  }

  private readonly scratch: Scratch = {
    read: () => this.ctx.storage.kv.get<Note>("scratch") ?? null,
    write: (note) => this.ctx.storage.kv.put("scratch", note),
  };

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
    const { triage, investigator } = agent.models;
    const save = (status: Saved["status"], next: RunState) => this.ctx.storage.kv.put("session", { plan, part, status, state: next } satisfies Saved);
    const end = (stop: Stop, result: RunState, problems: string[], signInAgain = false) => {
      save("ended", result);
      const accepted = problems.length === 0 && stop.reason === "finished";
      emit({ type: "session.ended", stop, accepted, ...(signInAgain && { sign_in_again: true as const }), problems: problems.map(withoutAddresses), result: result.result, answer: withoutAddresses(result.answer), ...result.spent });
    };
    const memory = this.ctx.storage.kv.get<Snapshot[]>("memory") ?? [];
    emit({ type: "session.started", part, org_id: plan.org_id, owner: plan.owner, trigger: plan.trigger, provider: this.env.FAKE_MODEL_URL ? "stand-in, not a model" : triage.provider, model: nameOf(triage), investigator_model: nameOf(investigator), ...plan.versions, memory: memory.map(({ owner, version, hash }) => ({ owner, version, hash })), budget: plan.budget });

    const recorder = new Recorder(emit);
    const key = this.env.MODEL_API_KEY;
    const [worker, helper] = [triage, investigator].map((part) => readyModel(part, key, this.env.FAKE_MODEL_URL)) as [ReadyModel, ReadyModel];
    const budget = new RunBudget(plan.budget, Date.now, state.spent);
    let connector: Connector | undefined;
    let month: MonthEnd | undefined;
    try {
      const door = sandboxFetch(environment.network.allowed_hosts, emit, lineTo(plan.org_id));
      let tools: WorkerTool[];
      let decide: DecidePermission;
      if (plan.probeUrl) {
        // The test of the open door: one tool that fetches, and nothing of any company.
        tools = [fetchPage(door)];
        decide = async (tool) => (tool === FETCH_PAGE ? { behavior: "allow" } : { behavior: "deny", reason: `This session has no ${tool}.` });
      } else {
        connector = await connectWithVault(plan.vault_id, plan.org_id, agent.mcp_server.url, door);
        const actions = actionLayer(this.env, { orgId: plan.org_id, userId: plan.owner }, plan.id);
        decide = createPermissions(policies);
        if (plan.job) {
          // The company comes from the vault, never from the job's name.
          const notes = exports.Job.getByName(`${plan.org_id}/${plan.job}`);
          const other = await notes.claim(plan.id);
          if (other) throw new Error(`Session ${other} is still at work on ${plan.job}.`);
          month = await openMonthEnd({ session: plan.id, notes, records: connector.records, actions, rules: decide, recorder });
          decide = month.decide;
        }
        const offered: readonly string[] = agent.tools;
        const remembering = memoryTools({ mounted: memory, scratch: this.scratch, records: connector.records, documents: plan.documents, emit, most: policies.flags_per_session, before: state.turns });
        if (plan.documents) {
          decide = forExceptions(plan.documents, decide);
          const { turns, dollars, seconds } = policies.investigation_budget;
          const investigate = investigateTool({
            system: systemFor(agent, plan.company_name, "investigation"),
            documents: plan.documents,
            records: connector.records,
            tools: connector.tools,
            decide,
            callModel: modelFor(plan.org_id, helper.call),
            costOf: helper.costOf,
            limits: { turns, dollars, seconds },
            most: policies.investigations_per_session,
            parent: budget,
            recorder,
            before: state.turns,
          });
          tools = [...connector.tools.filter((t) => t.definition.name !== "list_open_invoices"), investigate, ...actionTools(actions).filter((t) => t.definition.name === CREDIT), ...remembering, followUpTool({ documents: plan.documents, emit, most: policies.follow_ups_per_session, before: state.turns }), submitTool("the documents of this session")];
        } else tools = [...connector.tools, ...remembering, ...(month ? month.tools : [...actionTools(actions), submitTool()])];
        tools = tools.filter((t) => offered.includes(t.definition.name));
      }
      const loop = () => runLoop(
        state,
        {
          system: systemFor(agent, plan.company_name, plan.job ? { job: plan.job } : plan.documents && "exceptions", memory),
          tools,
          decide,
          callModel: modelFor(plan.org_id, worker.call),
          costOf: worker.costOf,
          budget,
          recorder,
          ...(month && { context: agent.month_end_context }),
        },
        answers,
      );
      if (month) {
        let stop: Stop = { reason: "finished", detail: "every open document has a verdict" };
        if (month.left().length > 0) ({ stop, ...state } = await loop());
        const { left, documents } = await month.finish();
        state = { ...state, result: { documents }, pending: [] };
        if (left.length === 0) return end(stop, state, []);
        const problem = `${left.length} open documents have no verdict yet, the first is ${left[0]}. Start ${plan.job} again to go on with them.`;
        return end(stop.reason === "finished" ? { reason: "incomplete", detail: problem } : stop, state, [problem]);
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
      end({ reason: error instanceof ServiceFailed ? "service_failed" : "failed", detail }, state, [detail], error instanceof CredentialEnded);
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
