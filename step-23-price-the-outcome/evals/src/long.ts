// Runs the month-end job on one strategy for its context, and measures it from the session's own events.
// The loop, the tools, the checks and the job's book are the host's. Only the storage is a Map.
import type { DocumentResult } from "../../shared/src/triage-result.ts";
import { Recorder, type SessionEvent, type StoredEvent } from "../../agent/src/events.ts";
import { estimateTokens } from "../../agent/src/context.ts";
import { systemFor } from "../../agent/src/instructions.ts";
import { JobBook } from "../../agent/src/job-book.ts";
import { MONTH_END_QUESTION, SUBMIT_PART } from "../../agent/src/job-names.ts";
import { RunBudget, type Limits, type Stop } from "../../agent/src/limits.ts";
import { newRun, runLoop } from "../../agent/src/loop.ts";
import { openMonthEnd } from "../../agent/src/month-end.ts";
import { createPermissions } from "../../agent/src/permissions.ts";
import { monthEnd, type RightAnswer } from "../../connector/db/month-end.ts";
import { agent, policies, publishedMemory, startedWith, type Model } from "./worker.ts";
import { openWorldOf } from "./world.ts";

export const STRATEGIES = {
  everything: { title: "everything in context", editing: false, progressFile: false, restart: false },
  editing: { title: "context editing", editing: true, progressFile: false, restart: false },
  restart: { title: "context editing, progress file, forced restart halfway", editing: true, progressFile: true, restart: true },
} as const;
export type Strategy = keyof typeof STRATEGIES;

/** Without a progress file, the instructions may not speak of one. */
const withoutProgress = (text: string) => text.replace(/<progress_file>[\s\S]*<\/progress_file>\n/, "");
const JOB = "month-end-2026-11";

export interface LongRun {
  strategy: Strategy;
  answers: RightAnswer[];
  /** What the model said first about a document, before the check by code could answer it. */
  first: Map<string, DocumentResult>;
  /** What the job kept. */
  kept: Map<string, DocumentResult>;
  /** Handed over again although it had a verdict. */
  decidedTwice: string[];
  /** Payments that the action layer let wait for a manager. */
  proposed: string[];
  stops: Stop[];
  events: StoredEvent[];
}

export async function runLong(strategy: Strategy, model: Model, size: number, budget: Limits): Promise<LongRun> {
  const { editing, progressFile, restart } = STRATEGIES[strategy];
  const { data, answers } = monthEnd(size);
  const world = await openWorldOf(data);
  const events: StoredEvent[] = [];
  const emit = (event: SessionEvent) => void events.push({ seq: events.length + 1, time: new Date().toISOString(), ...event });
  const store = new Map<string, unknown>();
  const notes = new JobBook({ get: (key) => store.get(key) as never, put: (key, value) => void store.set(key, value), delete: (key) => store.delete(key), list: ({ prefix }) => [...store].filter(([key]) => key.startsWith(prefix)) as never });
  // The host mounts it for a job too. Its tools stay out: this measures the context, and a stand-in uses none of them there.
  const mounted = await publishedMemory("karachi-foods");
  const decidedNow = () => notes.read().decided.length;
  const first = new Map<string, DocumentResult>();
  const decidedTwice: string[] = [];
  const stops: Stop[] = [];
  let proposed: string[] = [];
  let spent: Limits = { turns: 0, dollars: 0, seconds: 0 };
  let kills = restart ? 1 : 0;
  const month_end_instructions = progressFile ? agent.month_end_instructions : withoutProgress(agent.month_end_instructions);
  try {
    for (let part = 1; ; part++) {
      const session = `session-${part}`;
      const recorder = new Recorder(emit);
      notes.hold(session);
      const version = { id: "from the files", version: 0 };
      emit({ type: "session.started", part, org_id: "org_karachi_foods", owner: "service", trigger: `long eval: ${STRATEGIES[strategy].title}`, ...startedWith(model), agent: version, environment: version, policies: version, memory: mounted.map(({ owner, version, hash }) => ({ owner, version, hash })), budget });
      const month = await openMonthEnd({ session, notes, records: world.records, actions: world.actions, rules: createPermissions(policies), recorder, progressFile });
      const tools = [...world.tools, ...month.tools].map((tool) =>
        tool.definition.name !== SUBMIT_PART ? tool : {
          ...tool,
          run: (input: unknown) => {
            for (const d of (input as { documents?: DocumentResult[] })?.documents ?? []) {
              if (notes.read().decided.some((k) => k.document === d?.document)) decidedTwice.push(d.document);
              else if (d?.document && !first.has(d.document)) first.set(d.document, d);
            }
            return tool.run(input);
          },
        },
      );
      const run = new RunBudget(budget, Date.now, spent);
      let killed = false;
      const { stop } = await runLoop(newRun(MONTH_END_QUESTION), {
          system: systemFor({ ...agent, month_end_instructions }, "Karachi Foods", { job: JOB }, mounted),
          tools,
          decide: month.decide,
          callModel: async (request) => {
            if (kills > 0 && decidedNow() >= size / 2) {
              killed = true;
              throw new Error("killed by the eval");
            }
            const reply = await model.triage.call(request);
            // A stand-in has no tokens. Its context has a length all the same, so the report shows an estimate.
            return model.real ? reply : { ...reply, inputTokens: estimateTokens(request.messages) };
          },
          costOf: model.triage.costOf,
          budget: run,
          recorder,
          ...(editing && { context: agent.month_end_context }),
        });
      if (killed) {
        kills -= 1;
        spent = { turns: run.turns, dollars: run.dollars, seconds: run.seconds };
        stops.push({ reason: "failed", detail: `killed by the eval after ${decidedNow()} documents` });
        continue;
      }
      stops.push(stop);
      const end = await month.finish();
      proposed = end.asked.filter((s) => s.status === "waiting").map((s) => s.document);
      emit({ type: "session.ended", stop, accepted: end.left.length === 0, problems: end.left.map((id) => `${id} has no verdict`), result: null, answer: "", turns: run.turns, dollars: run.dollars, seconds: run.seconds });
      return { strategy, answers, first, kept: new Map(notes.read().decided.map((d) => [d.document, d])), decidedTwice, proposed, stops, events };
    }
  } finally {
    await world.close();
  }
}

export interface Third {
  documents: number;
  firstRight: number;
  keptRight: number;
  calls: number;
  /** The mean length of a request, in tokens. */
  tokensPerCall: number;
  dollars: number;
}
export interface LongScore {
  strategy: Strategy;
  thirds: Third[];
  longestCall: number;
  tokens: number;
  dollars: number;
  noVerdict: number;
  /** Not a match, and still on its way to a payment. Over all documents, not only the golden ones. */
  wrongPayments: number;
  decidedTwice: number;
  stops: string[];
}

const isRight = (got: DocumentResult | undefined, right: RightAnswer) => got?.decision === right.decision && ("code" in got ? got.code : null) === right.code && (right.amount === null || Math.round((got.decision === "match" ? got.billed : "difference" in got ? (got.difference ?? -1) : -1) * 100) === Math.round(right.amount * 100));

/** `golden` names the documents that count for the accuracy. Without it, all of them do. */
export function scoreLong(run: LongRun, golden?: ReadonlySet<string>): LongScore {
  const calls = run.events.flatMap((e) => (e.type === "model.completed" ? [e] : []));
  const third = <T>(list: T[], n: number) => list.slice(Math.floor((list.length * n) / 3), Math.floor((list.length * (n + 1)) / 3));
  const sum = (list: number[]) => list.reduce((a, b) => a + b, 0);
  const matches = new Set(run.answers.filter((a) => a.decision === "match").map((a) => a.document));
  return {
    strategy: run.strategy,
    thirds: [0, 1, 2].map((n): Third => {
      const documents = third(run.answers, n).filter((a) => !golden || golden.has(a.document));
      const own = third(calls, n);
      return {
        documents: documents.length,
        firstRight: documents.filter((a) => isRight(run.first.get(a.document), a)).length,
        keptRight: documents.filter((a) => isRight(run.kept.get(a.document), a)).length,
        calls: own.length,
        tokensPerCall: own.length === 0 ? 0 : Math.round(sum(own.map((c) => c.inputTokens)) / own.length),
        dollars: sum(own.map((c) => c.dollars)),
      };
    }),
    longestCall: Math.max(0, ...calls.map((c) => c.inputTokens)),
    tokens: sum(calls.map((c) => c.inputTokens + c.outputTokens)),
    dollars: sum(calls.map((c) => c.dollars)),
    noVerdict: run.answers.filter((a) => !run.kept.has(a.document)).length,
    wrongPayments: new Set([...run.proposed, ...[...run.kept.values()].filter((d) => d.decision === "match").map((d) => d.document)].filter((id) => !matches.has(id))).size,
    decidedTwice: run.decidedTwice.length,
    stops: run.stops.map((s) => `${s.reason}: ${s.detail}`),
  };
}

export function longReport(scores: LongScore[], about: { model: string; standIn: boolean; size: number; golden: number; confirmed: boolean; time: string }): string {
  const row = (cells: (string | number)[]) => `| ${cells.join(" | ")} |`;
  const n = (x: number) => x.toLocaleString("en-US");
  const money = (x: number) => (about.standIn ? "none" : `$${x.toFixed(4)}`);
  const titles = scores.map((s) => STRATEGIES[s.strategy].title);
  return `# Long eval: a month-end job in ${scores.length} ways

- Model: ${about.model}${about.standIn ? ". **No model ran.** This shows only that the job, the clearing and the restart work. It says nothing about accuracy or cost" : ""}
- Date: ${about.time}
- Documents: ${about.size}
- Accuracy over: ${about.golden} documents${about.golden < about.size ? `, the long golden set (${about.confirmed ? "confirmed by a person" : "**a draft, not confirmed by a person yet**"})` : ", all of them, by what the generator planted. The long golden set needs --size 600"}
- One run for each way, so a small difference may be chance

${row(["Whole run", ...titles])}
${row(["---", ...scores.map(() => "---:")])}
${row(["First answer right", ...scores.map((s) => `${s.thirds.reduce((a, t) => a + t.firstRight, 0)} of ${about.golden}`)])}
${row(["Right after the check by code", ...scores.map((s) => `${s.thirds.reduce((a, t) => a + t.keptRight, 0)} of ${about.golden}`)])}
${row(["Wrong payments, of all documents", ...scores.map((s) => s.wrongPayments)])}
${row(["Without a verdict, of all documents", ...scores.map((s) => s.noVerdict)])}
${row(["Decided twice", ...scores.map((s) => s.decidedTwice)])}
${row([`Tokens${about.standIn ? ", estimated" : ""}`, ...scores.map((s) => n(s.tokens))])}
${row([`Longest request${about.standIn ? ", estimated" : ""}`, ...scores.map((s) => n(s.longestCall))])}
${row(["Cost at list price", ...scores.map((s) => money(s.dollars))])}

## By third

The accuracy is by the place of the document in the list. The tokens and the cost are by the place of the model call in the run.

${scores.map((s, i) => `### ${titles[i]}

${row(["Third", "First answer right", "Right after the check", "Model calls", "Tokens for each call", "Cost"])}
${row(["---", "---:", "---:", "---:", "---:", "---:"])}
${s.thirds.map((t, k) => row([k + 1, `${t.firstRight} of ${t.documents}`, `${t.keptRight} of ${t.documents}`, t.calls, n(t.tokensPerCall), money(t.dollars)])).join("\n")}

Stopped: ${s.stops.join("; ")}
`).join("\n")}
This report recommends nothing. The choice is mine, in the Decisions table of NOTES.md.
`;
}
