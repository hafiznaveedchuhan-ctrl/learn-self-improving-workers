import { DurableObject, exports } from "cloudflare:workers";
import { z } from "zod";
import { acceptanceProblems } from "./acceptance.ts";
import { anthropicModel } from "./anthropic-model.ts";
import { answersFrom } from "./answers.ts";
import { openConnector, type Connector } from "./connector.ts";
import { Recorder, type SessionEvent, type StoredEvent } from "./events.ts";
import { groqModel } from "./groq-model.ts";
import { RunBudget, type Limits, type Stop } from "./limits.ts";
import { newRun, runLoop, type Answer, type RunResult, type RunState } from "./loop.ts";
import { sandboxFetch } from "./network.ts";
import { createPermissions, type DecidePermission } from "./permissions.ts";
import { costOf } from "./prices.ts";
import { proposeTool } from "./proposals.ts";
import type { ConfigSet, Resource } from "./resources.ts";
import { defineTool, type WorkerTool } from "./tools.ts";
import { CredentialEnded } from "./vault.ts";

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
}

interface Saved {
  plan: SessionPlan;
  part: number;
  status: "running" | "waiting" | "ended";
  state: RunState;
}

/** The company named by the token itself. The connector has already checked the token's signature. */
export function orgOf(token: string): string | undefined {
  try {
    const payload = token.split(".")[1]!.replaceAll("-", "+").replaceAll("_", "/");
    const { org_id } = JSON.parse(atob(payload)) as { org_id?: unknown };
    return typeof org_id === "string" ? org_id : undefined;
  } catch {
    return undefined;
  }
}

/** One session: its state, its events, and the loop that runs it. */
export class Session extends DurableObject<Env> {
  /** True while the loop runs in this instance. A restart in the middle loses it. */
  private active = false;

  start(plan: SessionPlan): Response {
    if (this.ctx.storage.kv.get("session")) return Response.json({ error: "This session exists already." }, { status: 409 });
    const question = plan.probeUrl ? `Fetch this page and say what it shows: ${plan.probeUrl}` : "Triage all open supplier documents.";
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

  read(): { status: string; events: StoredEvent[] } | undefined {
    const saved = this.ctx.storage.kv.get<Saved>("session");
    if (!saved) return undefined;
    return { status: this.statusOf(saved), events: [...this.ctx.storage.kv.list<StoredEvent>({ prefix: "event:" })].map(([, event]) => event) };
  }

  private statusOf(saved: Saved): string {
    return saved.status === "running" && !this.active ? "interrupted" : saved.status;
  }

  /** Runs one part. The events go to storage first, and also to the caller as they happen. */
  private run(saved: Saved, answers: Map<string, Answer>): Response {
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
      this.ctx.storage.kv.put(`event:${String(seq).padStart(6, "0")}`, stored);
      // A caller that has gone away does not stop the session. It can read the events later.
      writer.write(text.encode(`${JSON.stringify(stored)}\n`)).catch(() => {});
    };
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
      emit({ type: "session.ended", stop, accepted, ...(signInAgain && { sign_in_again: true as const }), problems, answer: result.answer, ...result.spent });
    };
    emit({ type: "session.started", part, org_id: plan.org_id, owner: plan.owner, trigger: plan.trigger, provider, model, ...plan.versions, budget: plan.budget });

    let connector: Connector | undefined;
    try {
      const door = sandboxFetch(environment.network.allowed_hosts, emit);
      let tools: WorkerTool[];
      let decide: DecidePermission;
      if (plan.probeUrl) {
        // The test of the open door: one tool that fetches, and nothing of any company.
        tools = [fetchPage(door)];
        decide = async (tool) => (tool === FETCH_PAGE ? { behavior: "allow" } : { behavior: "deny", reason: `This session has no ${tool}.` });
      } else {
        const vault = exports.Vault.getByName(plan.vault_id);
        const token = async () => {
          const got = await vault.token(agent.mcp_server.url);
          if (!got.ok) throw got.ended ? new CredentialEnded(`The stored sign-in can't be used: ${got.reason}. Sign in again.`) : new Error(`No token for the connector: ${got.reason}.`);
          return got.token;
        };
        // The token decides what is read, so the session's label must be the token's own company.
        if (orgOf(await token()) !== plan.org_id) throw new Error("The stored sign-in belongs to another company.");
        connector = await openConnector(agent.mcp_server.url, token, door);
        const desk = exports.Desk.getByName(plan.org_id);
        const proposals = { has: async (id: string) => desk.has(id), record: async (row: Parameters<Desk["record"]>[0]) => desk.record(row) };
        const offered: readonly string[] = agent.tools;
        tools = [...connector.tools, proposeTool(proposals, plan.id)].filter((t) => offered.includes(t.definition.name));
        decide = createPermissions(policies, connector.records, proposals);
      }
      const key = this.env.MODEL_API_KEY;
      const result: RunResult = await runLoop(
        state,
        {
          system: agent.instructions.replaceAll("{{company}}", plan.company_name),
          tools,
          decide,
          callModel: provider === "groq" ? groqModel(model, key) : anthropicModel(model, key),
          costOf: (usage) => costOf(model, usage),
          budget: new RunBudget(plan.budget, Date.now, state.spent),
          recorder: new Recorder(emit),
        },
        answers,
      );
      const { stop, ...next } = result;
      if (stop.reason === "waiting_for_approval") {
        save("waiting", next);
        emit({ type: "session.waiting", pending: next.pending.map(({ subject, summary }) => ({ subject, summary })), ...next.spent });
        return;
      }
      const problems = connector ? await acceptanceProblems(next.answer, connector.records) : [];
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

const FETCH_PAGE = "fetch_page";
const fetchPage = (door: typeof fetch) =>
  defineTool(FETCH_PAGE, "Fetch one web page and return the start of its text.", z.strictObject({ url: z.url() }), async ({ url }) => {
    const response = await door(url, { signal: AbortSignal.timeout(10_000) });
    return { status: response.status, text: (await response.text()).slice(0, 500) };
  });
type Desk = import("./registry.ts").Desk;
