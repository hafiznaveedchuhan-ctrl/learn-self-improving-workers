import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { acceptanceProblems } from "./acceptance.ts";
import { anthropicModel } from "./anthropic-model.ts";
import { answersFrom } from "./answers.ts";
import { COMPANIES, parseCompany } from "./companies.ts";
import { chooseModel } from "./config.ts";
import { connectorSettings, getToken, openConnector } from "./connector.ts";
import { groqModel } from "./groq-model.ts";
import { LIMITS, RunBudget } from "./limits.ts";
import { newRun, runLoop, type Answer, type Pending } from "./loop.ts";
import { createPermissions } from "./permissions.ts";
import { costOf, PRICES } from "./prices.ts";
import { loadMatchRule, systemPrompt } from "./prompt.ts";
import { ProposalFile } from "./proposals.ts";
import { describeTurn, money, runRecord } from "./report.ts";
import { RunFiles, type SavedRun } from "./run.ts";
import { RunTrace } from "./tracing.ts";

const here = (path: string) => new URL(path, import.meta.url);
const runs = new RunFiles(here("../runs/"));

async function askPerson(pending: Pending[]): Promise<Map<string, Answer>> {
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  const answers = new Map<string, Answer>();
  for (const { invoiceId, summary } of pending) {
    let said = "";
    while (said !== "y" && said !== "n") said = (await terminal.question(`\n${summary}\nReady to pay? (y/n) `)).trim().toLowerCase();
    const because = said === "n" ? (await terminal.question("Why not? ")).trim() : "";
    answers.set(invoiceId, { approved: said === "y", because });
  }
  terminal.close();
  return answers;
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      company: { type: "string" },
      save: { type: "boolean", default: false },
      resume: { type: "string" },
      approve: { type: "string", multiple: true },
      reject: { type: "string", multiple: true },
      because: { type: "string" },
    },
  });
  const matchRule = loadMatchRule();
  const date = new Date().toISOString();

  // A resumed run keeps the company, the model and the budget it started with.
  let run: SavedRun;
  let answers = new Map<string, Answer>();
  if (values.resume === undefined) {
    const company = parseCompany(values.company);
    const runId = `${date.slice(0, 19).replaceAll(":", "-")}-${company}-${randomUUID().slice(0, 8)}`;
    run = { version: 1, runId, company, ...chooseModel(process.env), startedAt: date, part: 1, status: "waiting", state: newRun("Triage all open supplier documents."), approvals: [] };
  } else {
    if (values.company !== undefined) throw new Error("A resumed run keeps its own company. Leave --company out.");
    run = runs.peek(values.resume);
    answers = answersFrom(run.state.pending, values);
  }
  const { company, provider, model, runId } = run;
  const keyName = provider === "groq" ? "GROQ_API_KEY" : "ANTHROPIC_API_KEY";
  const apiKey = process.env[keyName];
  if (!apiKey || apiKey.startsWith("your-")) throw new Error(`${keyName} is missing from .env.`);

  const settings = connectorSettings(process.env, company);
  const trigger = "command line, by hand";
  const proposals = new ProposalFile(here("../approvals.csv"), company, runId);
  // Everything that can fail before the first step is behind us, so the pause may now be used up.
  if (values.resume !== undefined) runs.take(runId);
  console.log(`Triage for ${COMPANIES[company]} on ${model}, run ${runId}, part ${run.part}\n`);

  for (;;) {
    // A pause can outlast a token, so every part signs in again, for the same company.
    const connector = await openConnector(settings.url, await getToken(settings));
    try {
      const trace = new RunTrace({ runId, company, provider, model, trigger, part: run.part });
      const result = await runLoop(
        run.state,
        {
          system: systemPrompt(COMPANIES[company], matchRule),
          tools: [...connector.tools, proposals.tool()],
          decide: createPermissions(connector.records, proposals),
          callModel: provider === "groq" ? groqModel(model, apiKey) : anthropicModel(model, apiKey),
          costOf: (usage) => costOf(model, usage),
          budget: new RunBudget(LIMITS, Date.now, run.state.spent),
          trace,
          onTurn: (turn) => console.log(describeTurn(turn)),
        },
        answers,
      );
      trace.save(here("../traces/"), `${runId}-${run.part}`);
      const time = new Date().toISOString();
      const approvals = [
        ...run.approvals,
        ...[...answers].map(([invoiceId, a]) => ({ invoiceId, answer: a.approved ? ("approved" as const) : ("rejected" as const), because: a.because, time })),
      ];

      if (result.stop.reason === "waiting_for_approval") {
        const { stop: _, ...state } = result;
        run = { ...run, part: run.part + 1, status: "waiting", state, approvals };
        runs.save(run);
        if (!process.stdin.isTTY) {
          console.log(`\nThe run is paused. These proposals wait for a person:\n${result.pending.map((p) => `- ${p.summary}`).join("\n")}`);
          console.log(`\nAnswer every one of them, for example:\n  npm run triage -- --resume ${runId} --approve ${result.pending[0]!.invoiceId} --reject <invoice> --because "<why>" --save`);
          return;
        }
        answers = await askPerson(result.pending);
        runs.take(runId);
        continue;
      }

      // No triage reaches a person until our own code has checked it.
      const problems = await acceptanceProblems(result.answer, connector.records);
      if (result.stop.reason !== "finished") problems.unshift(`the run stopped early: ${result.stop.reason} (${result.stop.detail})`);
      const traceFiles = Array.from({ length: run.part }, (_, i) => `traces/${runId}-${i + 1}.json`);
      const record = runRecord({ runId, company, model, trigger, date: run.startedAt, pricesChecked: PRICES.checked, traceFiles, approvals }, result, problems);
      const folder = problems.length === 0 ? "accepted" : "refused";
      mkdirSync(here(`../handover/${folder}/`), { recursive: true });
      writeFileSync(here(`../handover/${folder}/${runId}.md`), record);
      if (values.save) writeFileSync(here("../../run.md"), record);

      if (problems.length === 0) console.log(`\n${result.answer}\n\nThe acceptance check passed.`);
      else {
        console.log(`\nThis triage is NOT handed over:\n${problems.map((p) => `- ${p}`).join("\n")}`);
        process.exitCode = 1;
      }
      console.log(`Stop reason: ${result.stop.reason}. Cost: ${money(result.spent.dollars)} in ${result.spent.seconds.toFixed(1)} s.`);
      console.log(`Record: handover/${folder}/${runId}.md${values.save ? " and run.md" : ""}. Trace: npm run trace -- ${traceFiles.join(" ")}`);
      return;
    } finally {
      await connector.close();
    }
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
