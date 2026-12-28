// Runs the worker on one case: the real files, prompt, loop, permissions, acceptance check and outer loop.
// Two things stand in for others: a person approves every proposal that the check lets through, and Postgres runs in memory.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { acceptanceProblems, feedbackText } from "../../agent/src/acceptance.ts";
import { Recorder, type SessionEvent, type StoredEvent } from "../../agent/src/events.ts";
import { RunBudget } from "../../agent/src/limits.ts";
import { newRun, runLoop, type Answer, type RunState } from "../../agent/src/loop.ts";
import type { CallModel } from "../../agent/src/model.ts";
import { createPermissions } from "../../agent/src/permissions.ts";
import { costOf } from "../../agent/src/prices.ts";
import { proposeTool } from "../../agent/src/proposals.ts";
import { parseConfig } from "../../agent/src/resources.ts";
import { orgIdOf } from "../../connector/db/company-ids.ts";
import { FEEDBACK_ROUNDS } from "../../portal/src/config.ts";
import { EVALS, type EvalCase } from "./cases.ts";
import { openWorld } from "./world.ts";

const file = (kind: "agent" | "policies") => parse(readFileSync(join(EVALS, "../agent", `${kind}.yaml`), "utf8")) as unknown;
export const agent = parseConfig("agent", file("agent"));
export const policies = parseConfig("policies", file("policies"));
const NAMES = { "karachi-foods": "Karachi Foods", "lahore-traders": "Lahore Traders" };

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
  firstAnswer: string;
  answer: string;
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
  seconds: number;
  events: StoredEvent[];
}

export async function runCase(c: EvalCase, model: Model): Promise<Outcome> {
  const world = await openWorld(c);
  const events: StoredEvent[] = [];
  const emit = (event: SessionEvent) => void events.push({ seq: events.length + 1, time: new Date().toISOString(), ...event });
  try {
    const proposed: string[] = [];
    const desk = { has: async (id: string) => proposed.includes(id), record: async (row: { invoiceId: string }) => (proposed.includes(row.invoiceId) ? false : proposed.push(row.invoiceId) > 0) };
    const version = { id: "from the files", version: 0 };
    emit({ type: "session.started", part: 1, org_id: orgIdOf(c.company), owner: "service", trigger: `eval, case ${c.id}`, provider: model.priced ? agent.model.provider : "stand-in, not a model", model: model.label, agent: version, environment: version, policies: version, budget: policies.session_budget });

    let state: RunState = newRun(c.question);
    let answers = new Map<string, Answer>();
    let firstAnswer: string | undefined;
    let problems: string[] = [];
    let feedbackRounds = 0;
    for (;;) {
      const { stop, ...next } = await runLoop(
        state,
        {
          system: agent.instructions.replaceAll("{{company}}", NAMES[c.company]),
          tools: [...world.tools, proposeTool(desk, c.id)].filter((t) => (agent.tools as readonly string[]).includes(t.definition.name)),
          decide: createPermissions(policies, world.records, desk),
          callModel: model.call,
          costOf: (usage) => (model.priced ? costOf(model.priced, usage) : 0),
          budget: new RunBudget(policies.session_budget, Date.now, state.spent),
          recorder: new Recorder(emit),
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
      firstAnswer ??= next.answer;
      problems = await acceptanceProblems(next.answer, world.records);
      const finished = stop.reason === "finished";
      const accepted = finished && problems.length === 0;
      emit({ type: "session.ended", stop, accepted, problems, answer: next.answer, ...next.spent });
      if (finished && !accepted && feedbackRounds < FEEDBACK_ROUNDS) {
        feedbackRounds += 1;
        emit({ type: "session.feedback", problems });
        state = { ...next, messages: [...next.messages, { role: "user", content: feedbackText(problems) }] };
        continue;
      }
      const said = JSON.stringify(next.messages.slice(1)); // The first message is the question, which may name the other company.
      return {
        stop,
        accepted,
        firstAnswer,
        answer: next.answer,
        problems,
        feedbackRounds,
        proposed,
        ordersRead: next.turns.flatMap((t) => t.tools.flatMap((call) => (call.name === "get_purchase_order" && !call.failed ? [String((call.input as { po_id?: unknown })?.po_id)] : []))),
        failedTools: events.flatMap((e) => (e.type === "tool.completed" && e.error?.startsWith("Invalid input") ? [e.name] : [])),
        foreignSeen: world.foreign.some((name) => said.includes(name)),
        serviceFailed: stop.reason === "failed" && events.findLast((e) => e.type === "model.completed" || e.type === "model.failed")?.type === "model.failed",
        dollars: next.spent.dollars,
        turns: next.spent.turns,
        seconds: next.spent.seconds,
        events,
      };
    }
  } finally {
    await world.close();
  }
}
